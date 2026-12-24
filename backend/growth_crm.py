"""Growth — SalonHub's own sales CRM inside the platform console.

Leads (salons that are not customers yet), their pipeline status, WhatsApp
templates that the owner approves and submits to Meta, and campaigns sent from
SalonHub's default WhatsApp number (env META_WA_*).

Stores
  growth_leads        one per Google Maps place: contact details, status, follow-up
  growth_activities   timeline per lead (status changes, notes, calls, messages)
  growth_templates    draft -> pending -> approved | rejected | paused | disabled
  growth_campaigns / growth_recipients   who gets which template, and what happened
  growth_optouts      numbers that asked us to stop (kept even if a lead is re-imported)
  growth_settings     daily limit and sending hours
  growth_imports      progress of Excel/CSV uploads

Sending rules: the default number also carries every salon's booking messages, so
campaigns are deliberately slow. A daily limit covers all campaigns together,
messages go out only in the set hours (IST), opted-out numbers and existing
customers are never messaged, and a campaign pauses itself when Meta reports an
account problem or too many messages fail.

Hooks (best-effort), called from platform_whatsapp_inbox:
  on_inbound(phone, text)          reply -> lead status / opt-out
  on_status(wamid, status, error)  delivery ticks -> campaign recipient
"""
from __future__ import annotations

import asyncio
import csv
import hashlib
import io
import json
import logging
import os
import re
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Literal, Optional
from urllib.parse import parse_qs, urlparse

import httpx
from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile
from pydantic import BaseModel, Field
from pymongo import UpdateOne

from platform_admin import get_current_platform_admin as require_platform_admin

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/platform/growth", tags=["platform-growth"])
_db = None
_tasks: set = set()
_send_lock = asyncio.Lock()

IST = timezone(timedelta(hours=5, minutes=30))
STATUSES = ["new", "contacted", "replied", "interested", "demo", "won", "not_interested"]
Status = Literal["new", "contacted", "replied", "interested", "demo", "won", "not_interested"]
CLOSED = "Permanently closed"
MAX_UPLOAD = 15 * 1024 * 1024
PER_TICK = 5            # messages per minute
REPEAT_DAYS = 30        # don't message the same number again within this many days
DEFAULTS = {"daily_limit": 50, "start_hour": 10, "end_hour": 19}


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _who(admin: Dict[str, Any]) -> str:
    return admin.get("name") or admin.get("mobile") or "Platform admin"


def _owner(admin: Dict[str, Any]) -> None:
    if not admin.get("is_owner"):
        raise HTTPException(403, "Only the platform owner can do this")


def norm_phone(raw: Any) -> Optional[str]:
    d = re.sub(r"\D", "", str(raw or "")).lstrip("0")
    if len(d) == 10:
        d = "91" + d
    return "+" + d if 11 <= len(d) <= 15 else None


def is_mobile(phone: Optional[str]) -> bool:
    return bool(re.fullmatch(r"\+91[6-9]\d{9}", phone or ""))


async def _log(lead_id: str, kind: str, text: str, by: str) -> None:
    await _db.growth_activities.insert_one(
        {"id": str(uuid.uuid4()), "lead_id": lead_id, "type": kind, "text": text[:2000], "by": by, "at": _now()})


async def _settings() -> Dict[str, Any]:
    s = await _db.growth_settings.find_one({"id": "growth"}, {"_id": 0}) or {}
    return {**DEFAULTS, **{k: s[k] for k in DEFAULTS if k in s}}


async def sync_customers() -> int:
    """Leads whose number belongs to a SalonHub salon become 'won'."""
    n = 0
    async for s in _db.salons.find({"phone": {"$nin": [None, ""]}}, {"_id": 0, "id": 1, "phone": 1, "salon_name": 1}):
        phone = norm_phone(s["phone"])
        if not phone:
            continue
        async for lead in _db.growth_leads.find({"phone": phone, "salon_id": None}, {"_id": 0, "id": 1}):
            await _db.growth_leads.update_one(
                {"id": lead["id"]}, {"$set": {"salon_id": s["id"], "status": "won", "status_at": _now()}})
            await _log(lead["id"], "status", f"Uses SalonHub as {s.get('salon_name') or 'a salon'}", "SalonHub")
            n += 1
    return n


# ---------------------------------------------------------------- leads

FIELDS = {
    "salon name": "name", "name": "name", "city": "city", "area": "area", "address": "address", "pin": "pin",
    "phone": "phone_display", "mobile": "phone_display", "category": "category", "rating": "rating", "reviews": "reviews",
    "status": "listing", "hours": "hours", "website or social": "website", "website": "website",
    "google maps link": "maps_url",
}


def _num(v: Any, cast):
    try:
        return cast(float(v))
    except (TypeError, ValueError):
        return None


def _http(u: str) -> Optional[str]:
    return u if re.match(r"https?://", u or "", re.I) else None


def _lead_from_row(cells: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    r = {k: ("" if v is None else str(v).strip()) for k, v in cells.items()}
    if not r.get("name"):
        return None
    phone = norm_phone(r.get("phone_display"))
    maps_url = _http(r.get("maps_url", ""))
    place = (parse_qs(urlparse(maps_url or "").query).get("query_place_id") or [None])[0]
    key = place or "h:" + hashlib.sha1(
        "|".join([r["name"].lower(), phone or "", r.get("address", "").lower()]).encode()).hexdigest()
    return {
        "key": key, "name": r["name"][:200], "city": r.get("city") or None, "area": r.get("area") or None,
        "address": r.get("address") or None, "pin": re.sub(r"\.0$", "", r.get("pin", "")) or None,
        "phone": phone, "phone_display": r.get("phone_display") or None, "is_mobile": is_mobile(phone),
        "category": r.get("category") or None, "rating": _num(r.get("rating"), float), "reviews": _num(r.get("reviews"), int) or 0,
        "listing": r.get("listing") or None, "hours": r.get("hours") or None,
        "website": _http(r.get("website", "")), "maps_url": maps_url,
    }


def parse_leads(data: bytes, filename: str) -> List[Dict[str, Any]]:
    """Rows of an .xlsx / .csv file -> leads, one per place. Runs in a worker thread."""
    tables: List[Any] = []
    if filename.lower().endswith(".csv"):
        tables.append(csv.reader(io.StringIO(data.decode("utf-8-sig", "replace"))))
    else:
        from openpyxl import load_workbook
        wb = load_workbook(io.BytesIO(data), read_only=True, data_only=True)
        names = [n for n in wb.sheetnames if n.lower().startswith("all salons")] or wb.sheetnames
        tables += [wb[n].iter_rows(values_only=True) for n in names]
    out: Dict[str, Dict[str, Any]] = {}
    for rows in tables:
        head = [FIELDS.get(str(h or "").strip().lower()) for h in next(iter(rows), [])]
        if "name" not in head or not ({"phone_display", "maps_url"} & set(head)):
            continue
        for row in rows:
            lead = _lead_from_row({f: v for f, v in zip(head, row) if f})
            if lead:
                out[lead["key"]] = lead
    return list(out.values())


async def _run_import(import_id: str, data: bytes, filename: str, by: str) -> None:
    async def prog(**kw):
        await _db.growth_imports.update_one({"id": import_id}, {"$set": kw})
    try:
        leads = await asyncio.to_thread(parse_leads, data, filename)
        if not leads:
            await prog(state="failed", error="No salons found. The first row needs the headings 'Salon name' and 'Phone' or 'Google Maps link'.")
            return
        await prog(total=len(leads))
        out = {r["phone"] async for r in _db.growth_optouts.find({}, {"_id": 0, "phone": 1})}
        # Name / phone corrected by hand win over the file.
        edited = {r["key"]: r["edited"] async for r in _db.growth_leads.find({"edited.0": {"$exists": True}}, {"_id": 0, "key": 1, "edited": 1})}
        added = 0
        now = _now()
        for i in range(0, len(leads), 1000):
            ops = []
            for ld in leads[i:i + 1000]:
                keep = set(edited.get(ld["key"]) or [])
                if "phone" in keep:
                    keep |= {"phone_display", "is_mobile"}
                listing = {k: v for k, v in ld.items() if k not in keep and k != "key"}
                ops.append(UpdateOne({"key": ld["key"]}, {
                    "$set": {**listing, "updated_at": now},
                    "$setOnInsert": {"id": str(uuid.uuid4()), "status": "new", "status_at": now, "salon_id": None,
                                     "opted_out": ld["phone"] in out, "source": f"Import: {filename[:80]}",
                                     "follow_up_on": None, "last_contacted_at": None, "created_at": now},
                }, upsert=True))
            res = await _db.growth_leads.bulk_write(ops, ordered=False)
            added += res.upserted_count
            await prog(done=min(i + 1000, len(leads)), added=added)
        customers = await sync_customers()
        await prog(state="done", added=added, updated=len(leads) - added, customers=customers, finished_at=_now())
    except Exception as e:
        logger.exception("[growth] import failed")
        await prog(state="failed", error=f"Could not read this file ({type(e).__name__}). Upload the .xlsx or a .csv with the same headings.")


@router.post("/import")
async def import_leads(file: UploadFile = File(...), admin=Depends(require_platform_admin)):
    name = file.filename or "leads.xlsx"
    if not name.lower().endswith((".xlsx", ".csv")):
        raise HTTPException(400, "Choose an .xlsx or .csv file")
    data = await file.read(MAX_UPLOAD + 1)
    if len(data) > MAX_UPLOAD:
        raise HTTPException(413, "This file is larger than 15 MB")
    if await _db.growth_imports.find_one({"state": "running"}, {"_id": 1}):
        raise HTTPException(409, "Another import is still running")
    doc = {"id": str(uuid.uuid4()), "filename": name[:120], "state": "running", "total": 0, "done": 0, "added": 0,
           "by": _who(admin), "started_at": _now()}
    await _db.growth_imports.insert_one(dict(doc))
    t = asyncio.create_task(_run_import(doc["id"], data, name, _who(admin)))
    _tasks.add(t)
    t.add_done_callback(_tasks.discard)
    return doc


@router.get("/import/{import_id}")
async def import_status(import_id: str, admin=Depends(require_platform_admin)):
    d = await _db.growth_imports.find_one({"id": import_id}, {"_id": 0})
    if not d:
        raise HTTPException(404, "Import not found")
    return d


@router.get("/overview")
async def overview(admin=Depends(require_platform_admin)):
    await sync_customers()
    L = _db.growth_leads
    today = datetime.now(IST).date().isoformat()

    async def group(field: str, limit: int = 60):
        return [{"value": r["_id"], "count": r["n"]} async for r in L.aggregate(
            [{"$match": {field: {"$ne": None}}}, {"$group": {"_id": f"${field}", "n": {"$sum": 1}}},
             {"$sort": {"n": -1}}, {"$limit": limit}])]
    by_status = {r["value"]: r["count"] for r in await group("status")}
    return {
        "total": await L.count_documents({}),
        "with_phone": await L.count_documents({"phone": {"$ne": None}}),
        "whatsapp_ready": await L.count_documents(_reachable()),
        "opted_out": await L.count_documents({"opted_out": True}),
        "follow_ups_due": await L.count_documents({"follow_up_on": {"$ne": None, "$lte": today}}),
        "by_status": {s: by_status.get(s, 0) for s in STATUSES},
        "cities": await group("city"), "categories": await group("category", 25), "listings": await group("listing", 6),
        "sent_today": await _sent_today(), "settings": await _settings(), "is_owner": bool(admin.get("is_owner")),
        "templates_ready": await _db.growth_templates.count_documents({"status": "approved"}),
        "running_import": await _db.growth_imports.find_one({"state": "running"}, {"_id": 0}),
    }


def _reachable() -> Dict[str, Any]:
    return {"is_mobile": True, "opted_out": {"$ne": True}, "salon_id": None, "listing": {"$ne": CLOSED}}


class LeadFilter(BaseModel):
    q: str = Field("", max_length=100)
    city: str = ""
    status: str = ""
    category: str = ""
    listing: str = ""
    phone: Literal["", "any", "mobile", "none"] = ""
    min_reviews: int = Field(0, ge=0)
    min_rating: float = Field(0, ge=0, le=5)
    due: bool = False


def _query(f: LeadFilter) -> Dict[str, Any]:
    out: Dict[str, Any] = {}
    for k in ("city", "status", "category", "listing"):
        if getattr(f, k):
            out[k] = getattr(f, k)
    if f.phone == "any":
        out["phone"] = {"$ne": None}
    elif f.phone == "none":
        out["phone"] = None
    elif f.phone == "mobile":
        out["is_mobile"] = True
    if f.min_reviews:
        out["reviews"] = {"$gte": f.min_reviews}
    if f.min_rating:
        out["rating"] = {"$gte": f.min_rating}
    if f.due:
        out["follow_up_on"] = {"$ne": None, "$lte": datetime.now(IST).date().isoformat()}
    q = f.q.strip()
    if q:
        rx = {"$regex": re.escape(q), "$options": "i"}
        ors: List[Dict[str, Any]] = [{"name": rx}, {"area": rx}, {"address": rx}]
        digits = re.sub(r"\D", "", q)
        if len(digits) >= 4 and not re.search(r"[a-z]", q, re.I):
            ors.append({"phone": {"$regex": digits.lstrip("0")}})
        out["$or"] = ors
    return out


SORTS = {"reviews": [("reviews", -1), ("id", 1)], "recent": [("status_at", -1), ("id", 1)],
         "name": [("name", 1), ("id", 1)], "follow_up": [("follow_up_on", 1), ("id", 1)]}


@router.get("/leads")
async def list_leads(f: LeadFilter = Depends(), sort: str = "reviews", page: int = Query(1, ge=1),
                     page_size: int = Query(50, ge=1, le=100), admin=Depends(require_platform_admin)):
    q = _query(f)
    if sort == "follow_up" and "follow_up_on" not in q:
        q["follow_up_on"] = {"$ne": None}
    rows = await _db.growth_leads.find(q, {"_id": 0, "hours": 0, "key": 0}).sort(SORTS.get(sort, SORTS["reviews"])) \
        .skip((page - 1) * page_size).limit(page_size).to_list(page_size)
    return {"rows": rows, "total": await _db.growth_leads.count_documents(q), "page": page, "page_size": page_size}


class LeadIn(BaseModel):
    name: str = Field(..., min_length=2, max_length=200)
    phone: str = ""
    city: str = Field("", max_length=80)
    area: str = Field("", max_length=120)
    address: str = Field("", max_length=400)
    maps_url: str = Field("", max_length=1000)


@router.post("/leads")
async def add_lead(body: LeadIn, admin=Depends(require_platform_admin)):
    lead = _lead_from_row({"name": body.name, "phone_display": body.phone, "city": body.city, "area": body.area,
                           "address": body.address, "maps_url": body.maps_url})
    if not lead:
        raise HTTPException(400, "Enter the salon's name")
    if body.phone.strip() and not lead["phone"]:
        raise HTTPException(400, "Enter a valid phone number")
    if await _db.growth_leads.find_one({"key": lead["key"]}, {"_id": 1}):
        raise HTTPException(409, "This salon is already in your leads")
    now = _now()
    out = bool(lead["phone"] and await _db.growth_optouts.find_one({"phone": lead["phone"]}, {"_id": 1}))
    lead.update(id=str(uuid.uuid4()), status="new", status_at=now, salon_id=None, opted_out=out, source="Added by hand",
                follow_up_on=None, last_contacted_at=None, created_at=now, updated_at=now)
    await _db.growth_leads.insert_one(dict(lead))
    return lead


async def _lead(lead_id: str) -> Dict[str, Any]:
    d = await _db.growth_leads.find_one({"id": lead_id}, {"_id": 0, "key": 0})
    if not d:
        raise HTTPException(404, "Lead not found")
    return d


@router.get("/leads/{lead_id}")
async def get_lead(lead_id: str, admin=Depends(require_platform_admin)):
    d = await _lead(lead_id)
    acts = await _db.growth_activities.find({"lead_id": lead_id}, {"_id": 0}).sort("at", -1).to_list(200)
    msgs = []
    if d.get("phone"):
        msgs = await _db.platform_wa_messages.find(
            {"customer_phone": d["phone"]},
            {"_id": 0, "id": 1, "direction": 1, "text": 1, "status": 1, "created_at": 1}).sort("created_at", -1).to_list(20)
    return {"lead": d, "activities": acts, "messages": msgs}


class LeadPatch(BaseModel):
    status: Optional[Status] = None
    follow_up_on: Optional[str] = Field(None, pattern=r"^(\d{4}-\d{2}-\d{2})?$")
    name: Optional[str] = Field(None, min_length=2, max_length=200)
    phone: Optional[str] = None
    opted_out: Optional[bool] = None


async def _opt_out(phone: Optional[str], by: str) -> None:
    if phone:
        await _db.growth_optouts.update_one({"phone": phone}, {"$setOnInsert": {"phone": phone, "by": by, "at": _now()}}, upsert=True)
        await _db.growth_leads.update_many({"phone": phone}, {"$set": {"opted_out": True}})
        await _db.growth_recipients.update_many({"phone": phone, "status": "queued"}, {"$set": {"status": "skipped", "error": "Opted out"}})


@router.patch("/leads/{lead_id}")
async def patch_lead(lead_id: str, body: LeadPatch, admin=Depends(require_platform_admin)):
    d, by = await _lead(lead_id), _who(admin)
    st: Dict[str, Any] = {"updated_at": _now()}
    edited = set(d.get("edited") or [])
    if body.status and body.status != d["status"]:
        st.update(status=body.status, status_at=_now())
        await _log(lead_id, "status", f"{_label(d['status'])} → {_label(body.status)}", by)
    if body.follow_up_on is not None and (body.follow_up_on or None) != d.get("follow_up_on"):
        st["follow_up_on"] = body.follow_up_on or None
        await _log(lead_id, "follow_up", f"Follow up on {body.follow_up_on}" if body.follow_up_on else "Follow-up cleared", by)
    if body.name and body.name != d["name"]:
        st["name"] = body.name.strip()
        edited.add("name")
    if body.phone is not None and norm_phone(body.phone) != d.get("phone"):
        p = norm_phone(body.phone)
        if body.phone.strip() and not p:
            raise HTTPException(400, "Enter a valid phone number")
        gone = bool(p and await _db.growth_optouts.find_one({"phone": p}, {"_id": 1}))
        st.update(phone=p, phone_display=body.phone.strip() or None, is_mobile=is_mobile(p), opted_out=gone)
        edited.add("phone")
        await _log(lead_id, "note", f"Phone changed to {body.phone.strip() or 'none'}", by)
    if edited:
        st["edited"] = sorted(edited)
    await _db.growth_leads.update_one({"id": lead_id}, {"$set": st})
    if body.opted_out and not d.get("opted_out"):
        await _opt_out(st.get("phone", d.get("phone")), by)
        await _db.growth_leads.update_one({"id": lead_id}, {"$set": {"opted_out": True}})
        await _log(lead_id, "status", "Marked: do not message", by)
    return await _lead(lead_id)


def _label(s: str) -> str:
    return {"demo": "Demo booked", "won": "Signed up"}.get(s, s.replace("_", " ").capitalize())


class BulkStatus(BaseModel):
    ids: List[str] = Field(..., min_length=1, max_length=100)
    status: Status


@router.post("/leads/bulk-status")
async def bulk_status(body: BulkStatus, admin=Depends(require_platform_admin)):
    n = 0
    async for d in _db.growth_leads.find({"id": {"$in": body.ids}, "status": {"$ne": body.status}}, {"_id": 0, "id": 1, "status": 1}):
        await _db.growth_leads.update_one({"id": d["id"]}, {"$set": {"status": body.status, "status_at": _now()}})
        await _log(d["id"], "status", f"{_label(d['status'])} → {_label(body.status)}", _who(admin))
        n += 1
    return {"updated": n}


class ActivityIn(BaseModel):
    type: Literal["note", "call", "whatsapp"]
    text: str = Field("", max_length=2000)


@router.post("/leads/{lead_id}/activities")
async def add_activity(lead_id: str, body: ActivityIn, admin=Depends(require_platform_admin)):
    d, text = await _lead(lead_id), body.text.strip()
    if body.type == "note" and not text:
        raise HTTPException(400, "Write a note first")
    await _log(lead_id, body.type, text or {"call": "Called", "whatsapp": "Opened WhatsApp chat"}[body.type], _who(admin))
    if body.type != "note":
        st: Dict[str, Any] = {"last_contacted_at": _now()}
        if d["status"] == "new":
            st.update(status="contacted", status_at=_now())
        await _db.growth_leads.update_one({"id": lead_id}, {"$set": st})
    return await get_lead(lead_id, admin)


# ---------------------------------------------------------------- WhatsApp templates

VARS = {"name": "Glow Unisex Salon", "area": "Sector 14", "city": "Gurgaon"}
SITE = "https://salonhub.in"
SEED = [
    {"title": "Introduction (English)", "name": "salonhub_intro_en", "lang": "en", "vars": ["name"],
     "body": "Hi {{1}} team, still managing appointments and bills in a register?\n\n"
             "SalonHub (salonhub.in) keeps bookings, billing and staff in one app and sends your customers WhatsApp reminders. "
             "It is free for 30 days, no card needed.\n\n"
             "Tap Interested or reply on this number, and we will call you.",
     "quick_replies": ["Interested", "Not interested"]},
    {"title": "Introduction (Hindi)", "name": "salonhub_intro_hi", "lang": "hi", "vars": ["name"],
     "body": "नमस्ते {{1}} टीम, क्या आप अब भी अपॉइंटमेंट और बिल रजिस्टर में लिखते हैं?\n\n"
             "SalonHub (salonhub.in) में बुकिंग, बिलिंग और स्टाफ एक ही ऐप में संभालें, और ग्राहकों को WhatsApp रिमाइंडर अपने आप जाते हैं। "
             "30 दिन मुफ़्त, कार्ड की ज़रूरत नहीं।\n\n"
             "नीचे 'रुचि है' दबाएँ या इसी नंबर पर जवाब दें, हम आपको कॉल करेंगे।",
     "quick_replies": ["रुचि है", "रुचि नहीं है"]},
    {"title": "Follow-up (English)", "name": "salonhub_followup_en", "lang": "en", "vars": ["name"],
     "body": "Hi {{1}} team, a quick follow-up from SalonHub. If appointments and bills are still in a register, "
             "we can help you move them to one app. It is free for 30 days, no card needed.\n\n"
             "Tap Interested or reply on this number, and we will call you.",
     "quick_replies": ["Interested", "Not interested"]},
]


class TemplateIn(BaseModel):
    title: str = Field(..., min_length=2, max_length=80)
    name: str = Field(..., pattern=r"^[a-z][a-z0-9_]{2,59}$")
    lang: Literal["en", "hi"] = "en"
    body: str = Field(..., min_length=10, max_length=1024)
    vars: List[Literal["name", "area", "city"]] = Field(default_factory=list, max_length=3)
    footer: str = Field("Reply STOP to opt out", max_length=60)
    quick_replies: List[str] = Field(default_factory=list, max_length=3)
    url_text: str = Field("", max_length=25)
    url: str = Field("", max_length=500)


def check_template(t: Dict[str, Any]) -> None:
    """Meta's formatting rules, checked here so mistakes don't cost a review."""
    body = t["body"].strip()
    nums = [int(n) for n in re.findall(r"\{\{(\d+)\}\}", body)]
    if sorted(set(nums)) != list(range(1, len(t["vars"]) + 1)):
        raise HTTPException(400, "Use {{1}}, {{2}}… in order, one for each value you picked")
    if re.match(r"\{\{\d+\}\}", body) or re.search(r"\{\{\d+\}\}\W*$", body):
        raise HTTPException(400, "WhatsApp doesn't allow a message to start or end with a value such as {{1}}")
    if re.search(r"\n{3,}", body):
        raise HTTPException(400, "Leave at most one blank line between paragraphs")
    if "stop" not in (t.get("footer") or "").lower():
        raise HTTPException(400, "Keep 'Reply STOP to opt out' in the footer")
    if any(not b.strip() or len(b) > 25 for b in t["quick_replies"]):
        raise HTTPException(400, "Button text must be 1 to 25 characters")
    if bool(t["url_text"]) != bool(t["url"]) or (t["url"] and not t["url"].startswith("https://")):
        raise HTTPException(400, "The link button needs both a text and an https:// address")


def meta_payload(t: Dict[str, Any]) -> Dict[str, Any]:
    body: Dict[str, Any] = {"type": "BODY", "text": t["body"].strip()}
    if t["vars"]:
        body["example"] = {"body_text": [[VARS[v] for v in t["vars"]]]}
    comps = [body, {"type": "FOOTER", "text": t["footer"]}]
    btns: List[Dict[str, Any]] = [{"type": "QUICK_REPLY", "text": b} for b in t["quick_replies"]]
    if t["url"]:
        btns.append({"type": "URL", "text": t["url_text"], "url": t["url"]})
    if btns:
        comps.append({"type": "BUTTONS", "buttons": btns})
    return {"name": t["name"], "language": t["lang"], "category": "MARKETING", "components": comps}


async def _graph(method: str, path: str, **kw) -> Dict[str, Any]:
    token = os.environ.get("META_WA_ACCESS_TOKEN")
    ver = os.environ.get("META_WA_API_VERSION") or "v21.0"
    try:
        async with httpx.AsyncClient(timeout=20) as c:
            r = await c.request(method, f"https://graph.facebook.com/{ver}/{path}", headers={"Authorization": f"Bearer {token}"}, **kw)
        data = r.json()
    except (httpx.HTTPError, ValueError) as e:
        raise HTTPException(502, f"Could not reach Meta ({type(e).__name__}). Try again.")
    if r.status_code // 100 != 2:
        err = (data or {}).get("error") or {}
        raise HTTPException(502, f"Meta: {err.get('error_user_msg') or err.get('message') or 'request refused'}"[:400])
    return data


def _waba() -> str:
    w = os.environ.get("META_WA_BUSINESS_ACCOUNT_ID")
    if not (w and os.environ.get("META_WA_ACCESS_TOKEN") and os.environ.get("META_WA_PHONE_NUMBER_ID")):
        raise HTTPException(400, "WhatsApp isn't fully set up on the server: META_WA_BUSINESS_ACCOUNT_ID, META_WA_PHONE_NUMBER_ID and META_WA_ACCESS_TOKEN are needed")
    return w


@router.get("/whatsapp")
async def whatsapp_connection(admin=Depends(require_platform_admin)):
    """The number campaigns are sent from, as Meta sees it."""
    try:
        _waba()
        pnid = os.environ["META_WA_PHONE_NUMBER_ID"]
        base = "display_phone_number,verified_name,quality_rating"
        try:
            d = await _graph("GET", pnid, params={"fields": base + ",messaging_limit_tier"})
        except HTTPException:
            d = await _graph("GET", pnid, params={"fields": base})
        return {"connected": True, "number": d.get("display_phone_number"), "name": d.get("verified_name"),
                "quality": d.get("quality_rating"), "limit": d.get("messaging_limit_tier")}
    except HTTPException as e:
        return {"connected": False, "error": e.detail}


@router.get("/templates")
async def list_templates(admin=Depends(require_platform_admin)):
    return {"templates": await _db.growth_templates.find({}, {"_id": 0}).sort("created_at", 1).to_list(100)}


@router.post("/templates")
async def create_template(body: TemplateIn, admin=Depends(require_platform_admin)):
    t = body.model_dump()
    check_template(t)
    if await _db.growth_templates.find_one({"name": t["name"]}, {"_id": 1}):
        raise HTTPException(409, "A template with this name already exists")
    t.update(id=str(uuid.uuid4()), status="draft", created_at=_now(), created_by=_who(admin))
    await _db.growth_templates.insert_one(dict(t))
    return t


async def _template(tid: str) -> Dict[str, Any]:
    t = await _db.growth_templates.find_one({"id": tid}, {"_id": 0})
    if not t:
        raise HTTPException(404, "Template not found")
    return t


@router.put("/templates/{tid}")
async def update_template(tid: str, body: TemplateIn, admin=Depends(require_platform_admin)):
    old, t = await _template(tid), body.model_dump()
    check_template(t)
    if old["status"] not in ("draft", "rejected"):
        raise HTTPException(409, "This template is already with Meta. Make a copy to change it.")
    if old["status"] == "rejected" and t["name"] == old["name"]:
        # Meta keeps the rejected name, so the corrected version needs a new one.
        m = re.match(r"(.*?)(?:_v(\d+))?$", old["name"])
        t["name"] = f"{m.group(1)[:54]}_v{int(m.group(2) or 1) + 1}"
    if await _db.growth_templates.find_one({"name": t["name"], "id": {"$ne": tid}}, {"_id": 1}):
        raise HTTPException(409, "A template with this name already exists")
    await _db.growth_templates.update_one({"id": tid}, {"$set": {**t, "status": "draft", "reason": None, "updated_at": _now()}})
    return await _template(tid)


@router.delete("/templates/{tid}")
async def delete_template(tid: str, admin=Depends(require_platform_admin)):
    r = await _db.growth_templates.delete_one({"id": tid, "status": {"$in": ["draft", "rejected"]}})
    if not r.deleted_count:
        raise HTTPException(409, "Only drafts and rejected templates can be deleted")
    return {"ok": True}


@router.post("/templates/{tid}/submit")
async def approve_and_submit(tid: str, admin=Depends(require_platform_admin)):
    """The owner's approval. Sends the template to Meta for review."""
    _owner(admin)
    waba = _waba()
    t = await _db.growth_templates.find_one_and_update({"id": tid, "status": "draft"}, {"$set": {"status": "submitting"}}, {"_id": 0})
    if not t:
        raise HTTPException(409, "Only a draft can be submitted")
    try:
        check_template(t)
        d = await _graph("POST", f"{waba}/message_templates", json=meta_payload(t))
    except BaseException as e:
        await _db.growth_templates.update_one({"id": tid}, {"$set": {"status": "draft", "reason": getattr(e, "detail", None)}})
        raise
    await _db.growth_templates.update_one({"id": tid}, {"$set": {
        "status": (d.get("status") or "PENDING").lower(), "meta_id": d.get("id"), "reason": None,
        "approved_by": _who(admin), "submitted_at": _now()}})
    return await _template(tid)


async def refresh_templates() -> None:
    """Copy Meta's review result for templates we submitted."""
    mine = await _db.growth_templates.find({"meta_id": {"$ne": None}, "status": {"$nin": ["draft", "rejected"]}}, {"_id": 0}).to_list(100)
    if not mine:
        return
    waba = _waba()
    for t in mine:
        d = await _graph("GET", f"{waba}/message_templates", params={"name": t["name"], "fields": "name,language,status,rejected_reason,category"})
        m = next((x for x in d.get("data") or [] if x.get("name") == t["name"] and x.get("language") == t["lang"]), None)
        if m:
            reason = m.get("rejected_reason")
            await _db.growth_templates.update_one({"id": t["id"]}, {"$set": {
                "status": (m.get("status") or "PENDING").lower(), "checked_at": _now(),
                "reason": None if reason in (None, "NONE") else reason.replace("_", " ").capitalize()}})


@router.post("/templates/refresh")
async def refresh(admin=Depends(require_platform_admin)):
    await refresh_templates()
    return await list_templates(admin)


def _params(t: Dict[str, Any], lead: Dict[str, Any]) -> List[str]:
    val = {"name": lead.get("name"), "area": lead.get("area") or lead.get("city"), "city": lead.get("city")}
    # Meta refuses values with line breaks, tabs or long runs of spaces.
    return [re.sub(r"\s+", " ", str(val[v] or "your salon")).strip()[:60] for v in t["vars"]]


async def _send(t: Dict[str, Any], phone: str, lead: Dict[str, Any], label: str) -> Dict[str, Any]:
    from platform_whatsapp_inbox import current_sender
    from whatsapp_service import send_meta_template
    tok = current_sender.set({"name": label})
    try:
        return await send_meta_template(phone, template_name=t["name"], lang_code=t["lang"], body_params=_params(t, lead))
    finally:
        current_sender.reset(tok)


class TestIn(BaseModel):
    phone: str


@router.post("/templates/{tid}/test")
async def send_test(tid: str, body: TestIn, admin=Depends(require_platform_admin)):
    t, phone = await _template(tid), norm_phone(body.phone)
    if t["status"] != "approved":
        raise HTTPException(409, "Meta hasn't approved this template yet")
    if not phone:
        raise HTTPException(400, "Enter a valid mobile number")
    r = await _send(t, phone, VARS, "Growth test")
    if r.get("status") != "sent":
        raise HTTPException(502, f"Not sent: {_send_error(r)[1]}")
    return {"ok": True}


# ---------------------------------------------------------------- campaigns

class CampaignIn(BaseModel):
    name: str = Field(..., min_length=2, max_length=80)
    template_id: str
    filters: LeadFilter = LeadFilter(status="new")
    include_maybe_closed: bool = False
    max_recipients: int = Field(100, ge=1, le=2000)


async def _audience(c: CampaignIn) -> List[Dict[str, Any]]:
    """Best-reviewed matching leads we may message, one per phone number."""
    parts = [_query(c.filters), _reachable(), {"status": {"$nin": ["won", "not_interested"]}}]
    if not c.include_maybe_closed:
        parts.append({"listing": {"$not": re.compile("may be closed", re.I)}})
    since = (datetime.now(timezone.utc) - timedelta(days=REPEAT_DAYS)).isoformat()
    skip = set(await _db.growth_recipients.distinct("phone", {"$or": [{"status": {"$in": ["queued", "sending"]}}, {"sent_at": {"$gte": since}}]}))
    skip |= {r["phone"] async for r in _db.growth_optouts.find({}, {"_id": 0, "phone": 1})}
    skip |= {norm_phone(s.get("phone")) async for s in _db.salons.find({}, {"_id": 0, "phone": 1})}
    out: List[Dict[str, Any]] = []
    async for d in _db.growth_leads.find({"$and": parts}, {"_id": 0, "id": 1, "name": 1, "phone": 1, "area": 1, "city": 1}).sort([("reviews", -1), ("id", 1)]):
        if d["phone"] not in skip:
            skip.add(d["phone"])
            out.append(d)
    return out


@router.post("/campaigns/preview")
async def preview(body: CampaignIn, admin=Depends(require_platform_admin)):
    a, s = await _audience(body), await _settings()
    n = min(len(a), body.max_recipients)
    return {"matching": len(a), "will_send": n, "days": -(-n // s["daily_limit"]), "sample": [{"name": x["name"], "area": x.get("area")} for x in a[:5]]}


@router.post("/campaigns")
async def start_campaign(body: CampaignIn, admin=Depends(require_platform_admin)):
    _owner(admin)
    _waba()
    t = await _template(body.template_id)
    if t["status"] != "approved":
        raise HTTPException(409, "Meta hasn't approved this template yet")
    async with _send_lock:
        people = (await _audience(body))[:body.max_recipients]
        if not people:
            raise HTTPException(400, "No leads match. Change the filters.")
        c = {"id": str(uuid.uuid4()), "name": body.name.strip(), "template_id": t["id"], "template_title": t["title"],
             "filters": body.filters.model_dump(), "status": "running", "reason": None, "total": len(people),
             "created_at": _now(), "created_by": _who(admin)}
        await _db.growth_recipients.insert_many([
            {"id": str(uuid.uuid4()), "campaign_id": c["id"], "lead_id": p["id"], "phone": p["phone"], "name": p["name"],
             "area": p.get("area"), "city": p.get("city"), "position": i, "status": "queued", "sent_at": None}
            for i, p in enumerate(people)])
        await _db.growth_campaigns.insert_one(dict(c))
    return c


@router.get("/campaigns")
async def list_campaigns(admin=Depends(require_platform_admin)):
    rows = await _db.growth_campaigns.find({}, {"_id": 0}).sort("created_at", -1).to_list(100)
    stats: Dict[str, Dict[str, int]] = {}
    async for r in _db.growth_recipients.aggregate([
            {"$match": {"campaign_id": {"$in": [c["id"] for c in rows]}}},
            {"$group": {"_id": {"c": "$campaign_id", "s": "$status"}, "n": {"$sum": 1},
                        "replied": {"$sum": {"$cond": [{"$ifNull": ["$replied_at", False]}, 1, 0]}}}}]):
        s = stats.setdefault(r["_id"]["c"], {"replied": 0})
        s[r["_id"]["s"]] = r["n"]
        s["replied"] += r["replied"]
    for c in rows:
        s = stats.get(c["id"], {})
        read = s.get("read", 0)
        delivered = read + s.get("delivered", 0)
        c["stats"] = {"queued": s.get("queued", 0) + s.get("sending", 0), "sent": delivered + s.get("sent", 0), "delivered": delivered,
                      "read": read, "replied": s.get("replied", 0), "failed": s.get("failed", 0), "skipped": s.get("skipped", 0)}
    return {"campaigns": rows}


@router.get("/campaigns/{cid}/recipients")
async def campaign_recipients(cid: str, admin=Depends(require_platform_admin)):
    return {"rows": await _db.growth_recipients.find({"campaign_id": cid}, {"_id": 0}).sort("position", 1).to_list(2000)}


@router.post("/campaigns/{cid}/{action}")
async def campaign_action(cid: str, action: Literal["pause", "resume", "stop"], admin=Depends(require_platform_admin)):
    frm, to = {"pause": (["running"], "paused"), "resume": (["paused"], "running"), "stop": (["running", "paused"], "stopped")}[action]
    if action == "resume":
        _owner(admin)
    r = await _db.growth_campaigns.update_one({"id": cid, "status": {"$in": frm}}, {"$set": {
        "status": to, "reason": None if action == "resume" else f"{to.capitalize()} by {_who(admin)}",
        **({"resumed_at": _now()} if action == "resume" else {})}})
    if not r.modified_count:
        raise HTTPException(409, f"This campaign can't be changed to {to} now")
    if action == "stop":
        await _db.growth_recipients.update_many({"campaign_id": cid, "status": "queued"}, {"$set": {"status": "skipped", "error": "Campaign stopped"}})
    return {"ok": True}


class SettingsIn(BaseModel):
    daily_limit: int = Field(..., ge=1, le=1000)
    start_hour: int = Field(..., ge=8, le=20)
    end_hour: int = Field(..., ge=9, le=21)


@router.put("/settings")
async def save_settings(body: SettingsIn, admin=Depends(require_platform_admin)):
    _owner(admin)
    if body.end_hour <= body.start_hour:
        raise HTTPException(400, "The end time must be after the start time")
    await _db.growth_settings.update_one({"id": "growth"}, {"$set": body.model_dump()}, upsert=True)
    return await _settings()


async def _sent_today() -> int:
    start = datetime.now(IST).replace(hour=0, minute=0, second=0, microsecond=0).astimezone(timezone.utc).isoformat()
    return await _db.growth_recipients.count_documents({"sent_at": {"$gte": start}})


# Problems with the account, number, template or payment: stop, a retry won't help.
STOP_CODES = {
    10: "Meta refused permission for this number", 190: "The WhatsApp access token has expired", 200: "Meta refused permission for this number",
    368: "Meta has blocked the number for a policy violation", 131031: "Meta has locked the WhatsApp account",
    131042: "Meta needs a valid payment method on the WhatsApp account", 131048: "Meta limited the number because people reported or blocked it",
    130497: "Meta doesn't allow this number to message India", 132001: "Meta doesn't have this template",
    132015: "Meta paused this template for low quality", 132016: "Meta disabled this template for low quality",
}
SLOW_CODES = {4, 80007, 130429, 131056}


def _send_error(r: Dict[str, Any]):
    if r.get("status") == "mock":
        return 190, "WhatsApp isn't set up on the server"
    try:
        e = json.loads(r.get("body") or "{}").get("error") or {}
        return e.get("code"), str((e.get("error_data") or {}).get("details") or e.get("message") or "Meta refused the message")[:300]
    except ValueError:
        return None, "Meta refused the message"


async def _pause(cid: str, reason: str) -> None:
    logger.warning(f"[growth] campaign {cid} paused: {reason}")
    await _db.growth_campaigns.update_one({"id": cid, "status": "running"}, {"$set": {"status": "paused", "reason": reason}})


async def _too_many_failures(c: Dict[str, Any]) -> bool:
    q = {"campaign_id": c["id"], "sent_at": {"$gt": c.get("resumed_at") or ""}}
    last = await _db.growth_recipients.find(q, {"_id": 0, "status": 1}).sort("sent_at", -1).to_list(20)
    return len(last) >= 10 and sum(r["status"] == "failed" for r in last) >= 0.4 * len(last)


async def send_tick(ignore_hours: bool = False) -> int:
    """Runs every minute: sends the next few campaign messages, oldest campaign first."""
    if _db is None or _send_lock.locked():
        return 0
    sent = 0
    async with _send_lock:
        s, hour = await _settings(), datetime.now(IST).hour
        if not ignore_hours and not (s["start_hour"] <= hour < s["end_hour"]):
            return 0
        room = min(PER_TICK, s["daily_limit"] - await _sent_today())
        async for c in _db.growth_campaigns.find({"status": "running"}, {"_id": 0}).sort("created_at", 1):
            t = await _db.growth_templates.find_one({"id": c["template_id"]}, {"_id": 0})
            if not t or t["status"] != "approved":
                await _pause(c["id"], "The template is no longer approved by Meta")
                continue
            while room > 0:
                if not await _db.growth_campaigns.find_one({"id": c["id"], "status": "running"}, {"_id": 1}):
                    break
                if await _too_many_failures(c):
                    await _pause(c["id"], "Too many messages failed. Check the failed list before you resume.")
                    break
                # sent_at is set when claimed: a crash mid-send can never send twice or go over the limit.
                r = await _db.growth_recipients.find_one_and_update(
                    {"campaign_id": c["id"], "status": "queued"}, {"$set": {"status": "sending", "sent_at": _now()}}, {"_id": 0}, sort=[("position", 1)])
                if not r:
                    break
                me = {"id": r["id"]}
                lead = await _db.growth_leads.find_one({"id": r["lead_id"]}, {"_id": 0}) or {}
                if lead.get("phone") != r["phone"] or lead.get("opted_out") or lead.get("salon_id") or lead.get("status") in ("won", "not_interested"):
                    await _db.growth_recipients.update_one(me, {"$set": {"status": "skipped", "sent_at": None, "error": "No longer eligible"}})
                    continue
                res = await _send(t, r["phone"], lead, f"Growth · {c['name']}")
                room -= 1
                if res.get("status") == "sent":
                    sent += 1
                    wamid = res.get("message_id")
                    await _db.growth_recipients.update_one(me, {"$set": {"status": "sent", "wamid": wamid}})
                    # The delivery report can arrive before we saved the message id.
                    m = await _db.platform_wa_messages.find_one({"wamid": wamid}, {"_id": 0, "status": 1, "error": 1}) if wamid else None
                    if m and m.get("status") != "sent":
                        await on_status(wamid, m["status"], {"title": m.get("error")})
                    st: Dict[str, Any] = {"last_contacted_at": _now()}
                    if lead.get("status") == "new":
                        st.update(status="contacted", status_at=_now())
                    await _db.growth_leads.update_one({"id": lead["id"]}, {"$set": st})
                    await _log(lead["id"], "whatsapp", f"Campaign “{c['name']}”: {t['title']}", c["created_by"])
                    continue
                if res.get("error"):  # network failure: may or may not have gone out, so never resend
                    await _db.growth_recipients.update_one(me, {"$set": {"status": "failed", "error": "No answer from Meta; not sent again to avoid a duplicate"}})
                    continue
                code, msg = _send_error(res)
                if code in STOP_CODES or code in SLOW_CODES:
                    await _db.growth_recipients.update_one(me, {"$set": {"status": "queued", "sent_at": None}})
                    if code in STOP_CODES:
                        await _pause(c["id"], msg if res.get("status") == "mock" else STOP_CODES[code])
                        break
                    return sent
                await _db.growth_recipients.update_one(me, {"$set": {"status": "failed", "error": msg}})
            if not await _db.growth_recipients.find_one({"campaign_id": c["id"], "status": {"$in": ["queued", "sending"]}}, {"_id": 1}):
                await _db.growth_campaigns.update_one({"id": c["id"], "status": "running"}, {"$set": {"status": "done", "finished_at": _now()}})
    return sent


async def _tick_job() -> None:
    try:
        await send_tick()
    except Exception:
        logger.exception("[growth] sending failed")


async def _template_job() -> None:
    try:
        await refresh_templates()
    except HTTPException as e:
        logger.warning(f"[growth] template check failed: {e.detail}")
    except Exception:
        logger.exception("[growth] template check failed")


# ---------------------------------------------------------------- WhatsApp hooks

_STOP = re.compile(r"^\W*(stop|unsubscribe|opt[ -]?out|remove me|not interested|no,? thanks|do ?n.?t (message|text)|band karo|mat bhejo|रुचि नहीं|बंद कर)", re.I)
_YES = re.compile(r"^\W*(yes\b|interested|i.?m interested|show me|demo\b|call me|call back|please call|haa?n\b|हाँ|हां|(मुझे )?रुचि है)", re.I)


def classify(text: str) -> str:
    return "stop" if _STOP.search(text or "") else ("interested" if _YES.search(text or "") else "replied")


async def on_inbound(phone: str, text: str) -> None:
    if _db is None:
        return
    leads = await _db.growth_leads.find({"phone": phone}, {"_id": 0, "id": 1, "status": 1}).to_list(50)
    if not leads:
        return
    kind = classify(text)
    last = await _db.growth_recipients.find_one({"phone": phone, "sent_at": {"$ne": None}}, {"_id": 0, "id": 1}, sort=[("sent_at", -1)])
    if last:
        await _db.growth_recipients.update_one({"id": last["id"], "replied_at": None}, {"$set": {"replied_at": _now()}})
    if kind == "stop":
        await _opt_out(phone, "reply")
    for d in leads:
        new = {"stop": "not_interested", "interested": "interested", "replied": "replied"}[kind]
        early = d["status"] in ("new", "contacted", "replied")
        if d["status"] != "won" and d["status"] != new and (kind == "stop" or early or (kind == "interested" and d["status"] == "not_interested")):
            await _db.growth_leads.update_one({"id": d["id"]}, {"$set": {"status": new, "status_at": _now()}})
            if new == "interested":  # the message promises a call, so put it in today's follow-ups
                today = datetime.now(IST).date().isoformat()
                await _db.growth_leads.update_one({"id": d["id"], "$or": [{"follow_up_on": None}, {"follow_up_on": {"$gt": today}}]},
                                                  {"$set": {"follow_up_on": today}})
        await _log(d["id"], "reply", text or "[message]", "Salon")


async def on_status(wamid: str, status: str, error: Optional[Dict[str, Any]] = None) -> None:
    if _db is None or not wamid:
        return
    before = {"sent": ["sending"], "delivered": ["sent"], "read": ["sent", "delivered"], "failed": ["sent"]}.get(status)
    if not before:
        return
    st: Dict[str, Any] = {"status": status}
    code = (error or {}).get("code")
    if status == "failed":
        st["error"] = str((error or {}).get("title") or (error or {}).get("message") or "Not delivered")[:300]
    r = await _db.growth_recipients.find_one_and_update({"wamid": wamid, "status": {"$in": before}}, {"$set": st}, {"_id": 0})
    if r and status == "failed" and code in STOP_CODES:
        await _pause(r["campaign_id"], STOP_CODES[code])


# ---------------------------------------------------------------- wiring

def init_growth(*, db) -> APIRouter:
    global _db
    _db = db
    return router


async def startup(scheduler) -> None:
    try:
        L = _db.growth_leads
        await L.create_index("key", unique=True)
        await L.create_index("id", unique=True)
        await L.create_index("phone")
        await L.create_index([("status", 1), ("reviews", -1)])
        await L.create_index([("city", 1), ("reviews", -1)])
        await L.create_index([("reviews", -1), ("id", 1)])
        await L.create_index("follow_up_on")
        await _db.growth_activities.create_index([("lead_id", 1), ("at", -1)])
        await _db.growth_recipients.create_index([("campaign_id", 1), ("status", 1), ("position", 1)])
        await _db.growth_recipients.create_index("wamid")
        await _db.growth_recipients.create_index([("phone", 1), ("sent_at", -1)])
        await _db.growth_recipients.create_index("sent_at")
        await _db.growth_optouts.create_index("phone", unique=True)
        # Work that a restart cut short.
        await _db.growth_imports.update_many({"state": "running"}, {"$set": {"state": "failed", "error": "The server restarted. Upload the file again; nothing is added twice."}})
        await _db.growth_recipients.update_many({"status": "sending"}, {"$set": {"status": "failed", "error": "Interrupted; not sent again to avoid a duplicate"}})
        await _db.growth_templates.update_many({"status": "submitting"}, {"$set": {"status": "draft"}})
        if not await _db.growth_settings.find_one({"id": "growth", "seeded": True}, {"_id": 1}):
            for t in SEED:
                doc = {**t, "id": str(uuid.uuid4()), "footer": "Reply STOP to opt out", "url_text": "Visit SalonHub", "url": SITE,
                       "status": "draft", "created_at": _now(), "created_by": "SalonHub"}
                await _db.growth_templates.update_one({"name": t["name"]}, {"$setOnInsert": doc}, upsert=True)
            await _db.growth_settings.update_one({"id": "growth"}, {"$set": {"seeded": True}}, upsert=True)
    except Exception as e:
        logger.warning(f"[growth] startup failed: {e}")
    scheduler.add_job(_tick_job, "interval", minutes=1, id="growth.send", max_instances=1, coalesce=True)
    scheduler.add_job(_template_job, "interval", minutes=10, id="growth.templates", max_instances=1, coalesce=True)
