"""Growth CRM: import, pipeline, template approval at Meta, campaign sending and replies.

Runs in-process against a scratch MongoDB; Meta is faked, nothing is ever sent.
    TEST_MONGO_URL=mongodb://localhost:27017 pytest tests/test_growth_crm.py
"""
import asyncio
import io
import json
import os
import sys
import uuid

import httpx
import pytest
import pytest_asyncio

sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))
URL = os.environ.get("TEST_MONGO_URL")
pytestmark = [pytest.mark.asyncio, pytest.mark.skipif(not URL, reason="set TEST_MONGO_URL to a scratch MongoDB")]

import growth_crm as g  # noqa: E402
import platform_whatsapp_inbox as inbox  # noqa: E402
import whatsapp_service as wa  # noqa: E402

G = "/api/platform/growth"


class Sched:
    def add_job(self, *a, **k):
        pass


@pytest_asyncio.fixture(loop_scope="session")
async def env(monkeypatch):
    from fastapi import FastAPI
    from motor.motor_asyncio import AsyncIOMotorClient
    client = AsyncIOMotorClient(URL)
    name = "growth_test_" + uuid.uuid4().hex[:8]
    db = client[name]
    for k in ("META_WA_ACCESS_TOKEN", "META_WA_BUSINESS_ACCOUNT_ID", "META_WA_PHONE_NUMBER_ID"):
        monkeypatch.setenv(k, "x1")
    inbox.init_platform_wa_inbox(db=db)
    wa.configure_db(db)
    app = FastAPI()
    app.include_router(g.init_growth(db=db))
    admin = {"id": "a", "name": "Owner", "is_owner": True}
    app.dependency_overrides[g.require_platform_admin] = lambda: admin
    await g.startup(Sched())

    class E:
        pass
    e = E()
    e.db, e.admin, e.graph, e.sends, e.reply = db, admin, [], [], None

    async def graph(method, path, **kw):
        e.graph.append((method, path, kw))
        if method == "POST":
            return {"id": "m1", "status": "PENDING"}
        return {"data": [{"name": kw["params"]["name"], "language": "en", "status": "APPROVED", "rejected_reason": "NONE"}]}

    async def raw(payload, pnid, token):
        e.sends.append(payload)
        return e.reply or {"status": "sent", "message_id": f"w{len(e.sends)}"}
    monkeypatch.setattr(g, "_graph", graph)
    monkeypatch.setattr(wa, "_meta_post_raw", raw)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
        e.c = c
        yield e
    await client.drop_database(name)
    client.close()


def sheet(rows):
    from openpyxl import Workbook
    wb = Workbook()
    ws = wb.active
    ws.title = "All salons - Delhi"
    ws.append(["City", "Salon name", "Area", "Phone", "Reviews", "Status", "Google Maps link"])
    for i, (name, phone, reviews, status) in enumerate(rows):
        ws.append(["Delhi", name, "Rohini", phone, reviews, status, f"https://www.google.com/maps/search/?api=1&query=x&query_place_id=P{i}"])
    b = io.BytesIO()
    wb.save(b)
    return b.getvalue()


async def upload(e, rows):
    r = await e.c.post(f"{G}/import", files={"file": ("leads.xlsx", sheet(rows))})
    assert r.status_code == 200, r.text
    for _ in range(200):
        d = (await e.c.get(f"{G}/import/{r.json()['id']}")).json()
        if d["state"] != "running":
            return d
        await asyncio.sleep(0.02)
    raise AssertionError("import never finished")


H = "Hours listed"
ROWS = [("Alpha", "+91 98100 00001", 90, H), ("Alpha branch", "098100 00001", 80, H), ("Beta", "+91 98100 00002", 70, H),
        ("Landline", "+91 11 4100 0003", 60, H), ("Shut", "+91 98100 00004", 50, "Permanently closed"),
        ("Maybe", "+91 98100 00005", 40, "Hours not listed - may be closed"), ("NoPhone", None, 30, H),
        ("Customer", "+91 98100 00006", 20, H)]


async def approved(e):
    t = (await e.c.get(f"{G}/templates")).json()["templates"][0]
    assert (await e.c.post(f"{G}/templates/{t['id']}/submit")).status_code == 200
    await g.refresh_templates()
    return t["id"]


async def lead(e, name):
    return await e.db.growth_leads.find_one({"name": name})


async def test_import_is_repeatable_and_keeps_my_work(env):
    await env.db.salons.insert_one({"id": "s1", "phone": "+919810000006", "salon_name": "Customer"})
    d = await upload(env, ROWS)
    assert (d["state"], d["added"], d["customers"]) == ("done", 8, 1)
    a = await lead(env, "Alpha")
    r = await env.c.patch(f"{G}/leads/{a['id']}", json={"status": "demo", "phone": "9810000009", "follow_up_on": "2020-01-01"})
    assert r.status_code == 200, r.text
    d = await upload(env, ROWS)
    assert (d["added"], d["updated"]) == (0, 8)
    a = await lead(env, "Alpha")
    assert a["status"] == "demo" and a["phone"] == "+919810000009" and a["maps_url"].endswith("P0")
    o = (await env.c.get(f"{G}/overview")).json()
    assert o["total"] == 8 and o["follow_ups_due"] == 1 and o["by_status"]["won"] == 1
    assert (await env.c.get(f"{G}/leads", params={"q": "98100 00002"})).json()["total"] == 1
    assert (await env.c.get(f"{G}/leads", params={"due": True})).json()["total"] == 1


async def test_owner_approval_sends_template_to_meta(env):
    ts = (await env.c.get(f"{G}/templates")).json()["templates"]
    assert len(ts) == 3 and all(t["status"] == "draft" for t in ts) and not env.graph
    for t in ts:
        g.check_template(t)
    env.admin["is_owner"] = False
    assert (await env.c.post(f"{G}/templates/{ts[0]['id']}/submit")).status_code == 403
    env.admin["is_owner"] = True
    assert (await env.c.post(f"{G}/templates/{ts[0]['id']}/submit")).json()["status"] == "pending"
    method, path, kw = env.graph[0]
    assert (method, path) == ("POST", "x1/message_templates") and kw["json"]["category"] == "MARKETING"
    assert (await env.c.post(f"{G}/templates/{ts[0]['id']}/submit")).status_code == 409
    assert len(env.graph) == 1
    # A rejected template gets a new name when corrected.
    await env.db.growth_templates.update_one({"id": ts[1]["id"]}, {"$set": {"status": "rejected"}})
    r = await env.c.put(f"{G}/templates/{ts[1]['id']}", json={**ts[1], "body": "नमस्ते {{1}} टीम, कैसे हैं आप?"})
    assert r.json()["name"] == "salonhub_intro_hi_v2" and r.json()["status"] == "draft"
    bad = {"title": "Bad", "name": "bad_one", "body": "{{1}} hello there salon", "vars": ["name"]}
    assert (await env.c.post(f"{G}/templates", json=bad)).status_code == 400


async def test_campaign_audience_sending_and_replies(env):
    await env.db.salons.insert_one({"id": "s1", "phone": "+919810000006", "salon_name": "Customer"})
    await upload(env, ROWS)
    body = {"name": "First", "template_id": (await env.c.get(f"{G}/templates")).json()["templates"][0]["id"]}
    assert (await env.c.post(f"{G}/campaigns", json=body)).status_code == 409  # not approved
    body["template_id"] = await approved(env)
    p = (await env.c.post(f"{G}/campaigns/preview", json=body)).json()
    assert [x["name"] for x in p["sample"]] == ["Alpha", "Beta"]  # no landline, closed, maybe closed, customer, shared number
    c = (await env.c.post(f"{G}/campaigns", json=body)).json()
    assert await g.send_tick(ignore_hours=True) == 2
    assert await g.send_tick(ignore_hours=True) == 0
    assert [s["to"] for s in env.sends] == ["919810000001", "919810000002"]
    assert env.sends[0]["template"]["components"][0]["parameters"] == [{"type": "text", "text": "Alpha"}]
    assert (await lead(env, "Alpha"))["status"] == "contacted"

    def hook(frm, text):
        return {"messages": [{"id": uuid.uuid4().hex, "from": frm, "type": "text", "text": {"body": text}}]}
    await inbox.record_webhook_value({"statuses": [{"id": "w1", "status": "read"}, {"id": "w2", "status": "delivered"}]})
    await inbox.record_webhook_value(hook("919810000001", "Interested"))
    await inbox.record_webhook_value(hook("919810000002", "STOP"))
    a = await lead(env, "Alpha")
    assert a["status"] == "interested" and a["follow_up_on"]  # they were promised a call
    b = await lead(env, "Beta")
    assert b["status"] == "not_interested" and b["opted_out"]
    s = (await env.c.get(f"{G}/campaigns")).json()["campaigns"][0]
    assert s["status"] == "done"
    assert s["stats"] == {"queued": 0, "sent": 2, "delivered": 2, "read": 1, "replied": 2, "failed": 0, "skipped": 0}
    # Neither number is picked again, and the opt-out survives a new import.
    await env.db.growth_leads.delete_many({"name": "Beta"})
    await upload(env, ROWS)
    assert (await lead(env, "Beta"))["opted_out"]
    assert (await env.c.post(f"{G}/campaigns/preview", json=body)).json()["matching"] == 0
    assert c["total"] == 2


async def _run(env, n):
    await upload(env, [(f"S{i}", f"98110{i:05d}", 100 - i, H) for i in range(n)])
    r = await env.c.post(f"{G}/campaigns", json={"name": "Big", "template_id": await approved(env)})
    assert r.status_code == 200, r.text


async def _campaign(env):
    return (await env.c.get(f"{G}/campaigns")).json()["campaigns"][0]


async def test_daily_limit(env):
    await _run(env, 12)
    await env.c.put(f"{G}/settings", json={"daily_limit": 7, "start_hour": 10, "end_hour": 19})
    assert [await g.send_tick(ignore_hours=True) for _ in range(3)] == [5, 2, 0]
    assert (await _campaign(env))["stats"]["queued"] == 5


async def test_account_problem_pauses_and_keeps_the_queue(env):
    await _run(env, 6)
    env.reply = {"status": "failed", "body": json.dumps({"error": {"code": 131042, "message": "x"}})}
    await g.send_tick(ignore_hours=True)
    c = await _campaign(env)
    assert c["status"] == "paused" and "payment" in c["reason"] and c["stats"]["queued"] == 6 and len(env.sends) == 1
    env.reply = None
    assert (await env.c.post(f"{G}/campaigns/{c['id']}/resume")).status_code == 200
    assert await g.send_tick(ignore_hours=True) == 5


async def test_many_failures_pause(env):
    await _run(env, 30)
    env.reply = {"status": "failed", "body": json.dumps({"error": {"code": 131026, "message": "Undeliverable"}})}
    for _ in range(5):
        await g.send_tick(ignore_hours=True)
    c = await _campaign(env)
    assert c["status"] == "paused" and len(env.sends) == 10


async def test_unknown_result_is_never_resent(env):
    await _run(env, 1)
    env.reply = {"status": "failed", "error": "timeout"}
    for _ in range(3):
        await g.send_tick(ignore_hours=True)
    assert len(env.sends) == 1 and (await _campaign(env))["status"] == "done"


@pytest.mark.parametrize("text,kind", [
    ("STOP", "stop"), ("Not interested", "stop"), ("रुचि नहीं है", "stop"), ("Yes, show me", "interested"), ("हाँ, दिखाइए", "interested"),
    ("Yes, set it up", "interested"), ("Interested", "interested"), ("रुचि है", "interested"), ("Please call me", "interested"), ("What is the price?", "replied"), ("[image]", "replied")])
async def test_reply_meaning(text, kind):
    assert g.classify(text) == kind


@pytest.mark.parametrize("t", g.SEED, ids=lambda t: t["name"])
async def test_ready_made_drafts(t):
    g.check_template({**t, "footer": "Reply STOP to opt out", "url_text": "Visit SalonHub", "url": g.SITE})
    assert [g.classify(b) for b in t["quick_replies"]] == ["interested", "stop"]
