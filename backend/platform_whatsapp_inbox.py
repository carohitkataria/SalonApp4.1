"""Platform WhatsApp inbox — every message on SalonHub's default WhatsApp number.

The default number is the platform-owned Meta number (env META_WA_PHONE_NUMBER_ID).
Salons that haven't connected their own WhatsApp send through it, and customers
reply to it. Until now those replies were dropped (the webhook only kept messages
for salon-owned numbers) and outgoing sends weren't kept anywhere central.

Stores
  platform_wa_messages  {id, direction: in|out, customer_phone (+E164), customer_name,
                         salon_id, salon_name, text, kind: text|template|media,
                         template_name, wamid, status, error, sent_by:
                         salon|system|platform_admin, admin_name, created_at, read}
  platform_wa_threads   one per customer_phone: last message, unread count, salons,
                         last_inbound_at (24-hour reply window)

Hooks (best-effort — they never break a send or the webhook)
  record_outgoing(...)   called from whatsapp_service._meta_post when the send used
                         the platform number (no salon-owned connection)
  record_webhook_value() called from the Meta webhook for events on the platform
                         number: inbound messages + delivery/read statuses

Admin API (platform login), prefix /api/platform/wa-inbox
  GET  /summary                       unread total + salons that used the number
  GET  /threads?q=&salon_id=&view=    view: all | unread | needs_reply
  GET  /threads/{phone}/messages
  POST /threads/{phone}/read
  GET  /templates                     approved templates usable from the platform number
  POST /send {to, text | template_name, lang_code, params[]}
"""
from __future__ import annotations

import contextvars
import logging
import os
import re
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from platform_admin import get_current_platform_admin as require_platform_admin

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/platform/wa-inbox", tags=["platform-wa-inbox"])
_db = None

# Who is sending right now (set by the admin send endpoint so the send hook can
# tag the message as "Platform admin" instead of a salon/system send).
current_sender: contextvars.ContextVar[Optional[Dict[str, str]]] = contextvars.ContextVar("wa_sender", default=None)

WINDOW = timedelta(hours=24)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def platform_phone_number_id() -> Optional[str]:
    return os.environ.get("META_WA_PHONE_NUMBER_ID") or None


def _e164(raw: str) -> str:
    d = re.sub(r"\D", "", str(raw or ""))
    if len(d) == 10:
        d = "91" + d
    return "+" + d if d else ""


async def _salon_name(salon_id: Optional[str]) -> Optional[str]:
    if not salon_id or _db is None:
        return None
    s = await _db.salons.find_one({"id": salon_id}, {"_id": 0, "salon_name": 1, "name": 1})
    return (s or {}).get("salon_name") or (s or {}).get("name")


def _template_text(tpl: Dict[str, Any]) -> str:
    name = tpl.get("name") or "template"
    params: List[str] = []
    for comp in tpl.get("components") or []:
        if comp.get("type") == "body":
            params += [str(p.get("text", "")) for p in comp.get("parameters") or [] if p.get("type") == "text"]
    return f"[Template: {name}]" + (f" {' · '.join(p for p in params if p)}" if params else "")


async def _upsert_thread(doc: Dict[str, Any]) -> None:
    inc = {"message_count": 1}
    st: Dict[str, Any] = {
        "customer_phone": doc["customer_phone"],
        "last_text": (doc.get("text") or "")[:200],
        "last_direction": doc["direction"],
        "last_at": doc["created_at"],
        "last_status": doc.get("status"),
    }
    if doc.get("customer_name"):
        st["customer_name"] = doc["customer_name"]
    if doc.get("salon_id"):
        st["last_salon_id"] = doc["salon_id"]
        st["last_salon_name"] = doc.get("salon_name")
    if doc["direction"] == "in":
        inc["unread_count"] = 1
        st["last_inbound_at"] = doc["created_at"]
    update: Dict[str, Any] = {"$set": st, "$inc": inc, "$setOnInsert": {"created_at": doc["created_at"]}}
    if doc.get("salon_id"):
        update["$addToSet"] = {"salon_ids": doc["salon_id"]}
    await _db.platform_wa_threads.update_one({"customer_phone": doc["customer_phone"]}, update, upsert=True)


async def _insert(doc: Dict[str, Any]) -> Dict[str, Any]:
    doc.setdefault("id", str(uuid.uuid4()))
    doc.setdefault("created_at", _now())
    await _db.platform_wa_messages.insert_one(dict(doc))
    await _upsert_thread(doc)
    doc.pop("_id", None)
    return doc


# ---------------------------------------------------------------- hooks

async def record_outgoing(payload: Dict[str, Any], result: Dict[str, Any], salon_id: Optional[str]) -> None:
    """Log a send that went out on the platform number. Never raises."""
    if _db is None:
        return
    try:
        sender = current_sender.get()
        ptype = payload.get("type")
        if ptype == "text":
            text, kind, tname = (payload.get("text") or {}).get("body", ""), "text", None
        elif ptype == "template":
            tpl = payload.get("template") or {}
            text, kind, tname = _template_text(tpl), "template", tpl.get("name")
        else:
            text, kind, tname = f"[{ptype or 'message'}]", "media", None
        status = result.get("status") or "sent"
        err = None
        if status == "failed":
            err = (result.get("body") or result.get("error") or result.get("reason") or "")[:500]
        await _insert({
            "direction": "out",
            "customer_phone": _e164(payload.get("to")),
            "salon_id": None if sender else salon_id,
            "salon_name": None if sender else await _salon_name(salon_id),
            "text": text, "kind": kind, "template_name": tname,
            "wamid": result.get("message_id"),
            "status": status, "error": err,
            "sent_by": "platform_admin" if sender else ("salon" if salon_id else "system"),
            "admin_name": (sender or {}).get("name"),
            "read": True,
        })
    except Exception as e:  # pragma: no cover - logging only
        logger.warning(f"[wa-inbox] outgoing log failed: {e}")


def _inbound_text(msg: Dict[str, Any]) -> Dict[str, Any]:
    mtype = msg.get("type")
    out: Dict[str, Any] = {"kind": "text"}
    if mtype == "text":
        out["text"] = (msg.get("text") or {}).get("body") or ""
    elif mtype == "button":
        out["text"] = (msg.get("button") or {}).get("text") or ""
    elif mtype == "interactive":
        it = msg.get("interactive") or {}
        out["text"] = ((it.get("button_reply") or {}).get("title")) or ((it.get("list_reply") or {}).get("title")) or ""
    elif mtype in ("image", "video", "document", "audio", "voice", "sticker"):
        mo = msg.get(mtype) or {}
        out.update(kind="media", media_type=mtype, media_id=mo.get("id"), media_mime=mo.get("mime_type"),
                   media_filename=mo.get("filename"), text=mo.get("caption") or f"[{mtype}]")
    elif mtype == "location":
        loc = msg.get("location") or {}
        out["text"] = f"[location] {loc.get('name') or ''} {loc.get('latitude', '')},{loc.get('longitude', '')}".strip()
    else:
        out["text"] = f"[{mtype or 'message'}]"
    return out


async def record_webhook_value(value: Dict[str, Any]) -> int:
    """Store inbound messages + apply delivery statuses for one webhook `value`
    on the platform number. Returns the number of new inbound messages."""
    if _db is None:
        return 0
    stored = 0
    contacts = {c.get("wa_id"): ((c.get("profile") or {}).get("name") or "") for c in value.get("contacts") or []}
    for msg in value.get("messages") or []:
        try:
            wamid = msg.get("id")
            if wamid and await _db.platform_wa_messages.find_one({"wamid": wamid}, {"_id": 1}):
                continue
            phone = _e164(msg.get("from"))
            # Which salon is the customer answering? The quoted message tells us
            # exactly; otherwise use the salon that last messaged this customer.
            salon_id = salon_name = None
            ctx_id = (msg.get("context") or {}).get("id")
            ref = None
            if ctx_id:
                ref = await _db.platform_wa_messages.find_one({"wamid": ctx_id}, {"_id": 0, "salon_id": 1, "salon_name": 1})
            if not ref:
                ref = await _db.platform_wa_messages.find_one(
                    {"customer_phone": phone, "direction": "out", "salon_id": {"$ne": None}},
                    {"_id": 0, "salon_id": 1, "salon_name": 1}, sort=[("created_at", -1)])
            if ref:
                salon_id, salon_name = ref.get("salon_id"), ref.get("salon_name")
            ts = msg.get("timestamp")
            created = datetime.fromtimestamp(int(ts), timezone.utc).isoformat() if ts else _now()
            content = _inbound_text(msg)
            await _insert({
                "direction": "in", "customer_phone": phone,
                "customer_name": contacts.get(msg.get("from")) or None,
                "salon_id": salon_id, "salon_name": salon_name,
                "wamid": wamid, "reply_to_wamid": ctx_id, "status": "received", "read": False,
                "created_at": created, **content,
            })
            stored += 1
            try:  # a sales lead answering: move it along in Growth
                import growth_crm
                await growth_crm.on_inbound(phone, content.get("text") or "")
            except Exception as e:
                logger.warning(f"[wa-inbox] growth lead update failed: {e}")
        except Exception as e:
            logger.warning(f"[wa-inbox] inbound store failed: {e}")
    order = {"sent": 1, "delivered": 2, "read": 3, "failed": 4}
    for st in value.get("statuses") or []:
        try:
            new = st.get("status")
            try:
                import growth_crm
                await growth_crm.on_status(st.get("id"), new, (st.get("errors") or [None])[0])
            except Exception as e:
                logger.warning(f"[wa-inbox] growth status update failed: {e}")
            m = await _db.platform_wa_messages.find_one({"wamid": st.get("id")}, {"_id": 0, "status": 1, "customer_phone": 1})
            if not m or order.get(new, 0) <= order.get(m.get("status"), 0):
                continue
            upd: Dict[str, Any] = {"status": new}
            if new == "failed":
                errs = st.get("errors") or [{}]
                upd["error"] = (errs[0].get("title") or errs[0].get("message") or "failed")[:300]
            await _db.platform_wa_messages.update_one({"wamid": st.get("id")}, {"$set": upd})
            latest = await _db.platform_wa_messages.find_one(
                {"customer_phone": m["customer_phone"]}, {"_id": 0, "wamid": 1}, sort=[("created_at", -1)])
            if (latest or {}).get("wamid") == st.get("id"):
                await _db.platform_wa_threads.update_one({"customer_phone": m["customer_phone"]}, {"$set": {"last_status": new}})
        except Exception as e:
            logger.warning(f"[wa-inbox] status update failed: {e}")
    return stored


# ---------------------------------------------------------------- admin API

def _window_open(thread: Optional[Dict[str, Any]]) -> bool:
    li = (thread or {}).get("last_inbound_at")
    if not li:
        return False
    try:
        return datetime.now(timezone.utc) - datetime.fromisoformat(li) < WINDOW
    except Exception:
        return False


def _thread_out(t: Dict[str, Any]) -> Dict[str, Any]:
    t.pop("_id", None)
    t["window_open"] = _window_open(t)
    t["needs_reply"] = t.get("last_direction") == "in"
    return t


@router.get("/summary")
async def summary(admin=Depends(require_platform_admin)):
    unread = await _db.platform_wa_threads.count_documents({"unread_count": {"$gt": 0}})
    needs = await _db.platform_wa_threads.count_documents({"last_direction": "in"})
    ids = await _db.platform_wa_messages.distinct("salon_id", {"salon_id": {"$ne": None}})
    salons = await _db.salons.find({"id": {"$in": ids}}, {"_id": 0, "id": 1, "salon_name": 1}).to_list(500)
    return {
        "unread_threads": unread, "needs_reply": needs,
        "platform_number_configured": bool(platform_phone_number_id() and os.environ.get("META_WA_ACCESS_TOKEN")),
        "salons": sorted([{"id": s["id"], "name": s.get("salon_name") or s["id"]} for s in salons], key=lambda s: s["name"].lower()),
    }


@router.get("/threads")
async def list_threads(q: str = "", salon_id: str = "", view: str = "all", limit: int = 100,
                       admin=Depends(require_platform_admin)):
    flt: Dict[str, Any] = {}
    if view == "unread":
        flt["unread_count"] = {"$gt": 0}
    elif view == "needs_reply":
        flt["last_direction"] = "in"
    if salon_id:
        flt["salon_ids"] = salon_id
    if q.strip():
        rx = {"$regex": re.escape(q.strip()), "$options": "i"}
        digits = re.sub(r"\D", "", q)
        ors: List[Dict[str, Any]] = [{"customer_name": rx}, {"last_text": rx}, {"last_salon_name": rx}]
        if digits:
            ors.append({"customer_phone": {"$regex": digits}})
        flt["$or"] = ors
    rows = await _db.platform_wa_threads.find(flt, {"_id": 0}).sort("last_at", -1).to_list(max(1, min(limit, 300)))
    return {"threads": [_thread_out(r) for r in rows]}


@router.get("/threads/{phone}/messages")
async def thread_messages(phone: str, limit: int = 300, admin=Depends(require_platform_admin)):
    p = _e164(phone)
    msgs = await _db.platform_wa_messages.find({"customer_phone": p}, {"_id": 0}).sort("created_at", 1).to_list(max(1, min(limit, 1000)))
    t = await _db.platform_wa_threads.find_one({"customer_phone": p}, {"_id": 0})
    return {"thread": _thread_out(t) if t else {"customer_phone": p, "window_open": False}, "messages": msgs}


@router.post("/threads/{phone}/read")
async def mark_read(phone: str, admin=Depends(require_platform_admin)):
    p = _e164(phone)
    await _db.platform_wa_messages.update_many({"customer_phone": p, "direction": "in", "read": False}, {"$set": {"read": True}})
    await _db.platform_wa_threads.update_one({"customer_phone": p}, {"$set": {"unread_count": 0}})
    return {"ok": True}


def _template_vars(payload: Dict[str, Any]) -> int:
    for c in (payload or {}).get("components") or []:
        if str(c.get("type", "")).upper() == "BODY":
            return len(set(re.findall(r"\{\{(\d+)\}\}", c.get("text") or "")))
    return 0


@router.get("/templates")
async def templates(admin=Depends(require_platform_admin)):
    rows = await _db.platform_template_library.find({}, {"_id": 0}).to_list(300)
    out = []
    for r in rows:
        mp = r.get("meta_payload") or {}
        body = next((c.get("text") for c in mp.get("components") or [] if str(c.get("type", "")).upper() == "BODY"), "")
        out.append({"name": mp.get("name") or r.get("name"), "label": r.get("friendly_name") or r.get("name"),
                    "lang_code": mp.get("language") or r.get("lang_code") or "en", "category": r.get("category"),
                    "body": body, "params": _template_vars(mp)})
    return {"templates": [t for t in out if t["name"]]}


class SendIn(BaseModel):
    to: str
    text: Optional[str] = Field(None, max_length=4096)
    template_name: Optional[str] = None
    lang_code: str = "en"
    params: List[str] = []


@router.post("/send")
async def send(body: SendIn, admin=Depends(require_platform_admin)):
    to = _e164(body.to)
    if len(re.sub(r"\D", "", to)) < 11:
        raise HTTPException(400, "Enter a valid mobile number with country code")
    from whatsapp_service import send_meta_template, send_meta_text
    thread = await _db.platform_wa_threads.find_one({"customer_phone": to}, {"_id": 0})
    token = current_sender.set({"name": admin.get("name") or admin.get("mobile") or "Platform admin"})
    try:
        if body.template_name:
            res = await send_meta_template(to, template_name=body.template_name, lang_code=body.lang_code or "en",
                                           body_params=[p for p in body.params], salon_id=None)
        else:
            text = (body.text or "").strip()
            if not text:
                raise HTTPException(400, "Type a message")
            if not _window_open(thread):
                raise HTTPException(409, "This customer hasn't messaged in the last 24 hours. WhatsApp only allows an approved template now.")
            res = await send_meta_text(to, text, salon_id=None)
    finally:
        current_sender.reset(token)
    last = await _db.platform_wa_messages.find_one({"customer_phone": to, "direction": "out"}, {"_id": 0}, sort=[("created_at", -1)])
    if res.get("status") == "failed":
        raise HTTPException(502, f"WhatsApp rejected the message: {(res.get('body') or res.get('error') or '')[:300]}")
    return {"status": res.get("status"), "message": last}


def _mask(v: Optional[str]) -> Optional[str]:
    v = str(v or "")
    return ("…" + v[-4:]) if len(v) > 4 else (v or None)


@router.get("/diagnostics")
async def diagnostics(admin=Depends(require_platform_admin)):
    """Connection check: is Meta calling our webhook, and where did messages go?"""
    pnid = platform_phone_number_id()
    since = (datetime.now(timezone.utc) - timedelta(hours=24)).isoformat()
    hits = await _db.wa_webhook_log.find({}, {"_id": 0, "received_dt": 0}).sort("received_at", -1).to_list(25)
    salon_ids = {c.get("routed_to") for h in hits for c in h.get("changes") or [] if c.get("routed_to") not in (None, "platform")}
    conns = await _db.salon_channel_connections.find(
        {"provider": "meta", "phone_number_id": {"$exists": True, "$ne": None}},
        {"_id": 0, "salon_id": 1, "phone_number_id": 1, "display_name": 1, "status": 1, "connected_at": 1}).to_list(500)
    salon_ids |= {c["salon_id"] for c in conns}
    names = {x["id"]: x.get("salon_name") or x["id"] for x in await _db.salons.find(
        {"id": {"$in": list(salon_ids)}}, {"_id": 0, "id": 1, "salon_name": 1}).to_list(1000)}
    for h in hits:
        for c in h.get("changes") or []:
            rt = c.get("routed_to")
            c["routed_label"] = "Platform inbox" if rt == "platform" else f"{names.get(rt, rt)} (salon's own chat)"
            c["phone_number_id"] = _mask(c.get("phone_number_id"))
            c["from"] = [_mask(f) for f in c.get("from") or []]
    # Recent customer messages that went to salons' own numbers (not this inbox).
    salon_inbound = await _db.whatsapp_messages.find(
        {"direction": "in", "provider": "meta"},
        {"_id": 0, "salon_id": 1, "customer_phone": 1, "customer_name": 1, "text": 1, "created_at": 1}).sort("created_at", -1).to_list(10)
    for m in salon_inbound:
        m["salon_name"] = names.get(m.get("salon_id")) or (await _salon_name(m.get("salon_id"))) or m.get("salon_id")
        m["customer_phone"] = _mask(m.get("customer_phone"))
        m["text"] = (m.get("text") or "")[:80]
    base = (os.environ.get("BACKEND_PUBLIC_URL") or os.environ.get("APP_BASE_URL") or "").rstrip("/")
    return {
        "platform_number_id": _mask(pnid),
        "platform_number_set": bool(pnid),
        "access_token_set": bool(os.environ.get("META_WA_ACCESS_TOKEN")),
        "verify_token_set": bool(os.environ.get("META_WA_WEBHOOK_VERIFY_TOKEN") or os.environ.get("META_WEBHOOK_VERIFY_TOKEN")),
        "app_secret_set": bool(os.environ.get("META_APP_SECRET") or os.environ.get("META_WA_APP_SECRET")),
        "callback_url": f"{base}/api/webhooks/whatsapp" if base else "/api/webhooks/whatsapp",
        "last_webhook_at": hits[0]["received_at"] if hits else None,
        "webhooks_24h": await _db.wa_webhook_log.count_documents({"received_at": {"$gte": since}}),
        "messages_24h": await _db.wa_webhook_log.count_documents({"received_at": {"$gte": since}, "changes.messages": {"$gt": 0}}),
        "recent": hits,
        "salon_numbers": [{"salon_id": c["salon_id"], "salon_name": names.get(c["salon_id"], c["salon_id"]),
                           "phone_number_id": _mask(c.get("phone_number_id")), "display_name": c.get("display_name"),
                           "status": c.get("status"), "is_platform_number": bool(pnid) and c.get("phone_number_id") == pnid}
                          for c in conns],
        "salon_inbound": salon_inbound,
    }


def init_platform_wa_inbox(*, db) -> APIRouter:
    global _db
    _db = db
    return router


async def ensure_indexes() -> None:
    if _db is None:
        return
    try:
        await _db.platform_wa_messages.create_index([("customer_phone", 1), ("created_at", 1)])
        await _db.platform_wa_messages.create_index("wamid", sparse=True)
        await _db.platform_wa_threads.create_index("customer_phone", unique=True)
        await _db.platform_wa_threads.create_index([("last_at", -1)])
        await _db.wa_webhook_log.create_index("received_dt", expireAfterSeconds=7 * 24 * 3600)
        await _db.wa_webhook_log.create_index([("received_at", -1)])
    except Exception as e:
        logger.warning(f"[wa-inbox] index creation failed: {e}")
