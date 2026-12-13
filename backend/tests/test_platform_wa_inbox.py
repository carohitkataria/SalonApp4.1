"""Platform WhatsApp inbox: outgoing sends on the default number are logged with the
sending salon, customer replies (previously dropped) are stored, the owner can
reply / send templates, statuses update ticks, and salon-own-number chats stay out.
"""
import asyncio
import os
import random
import uuid

import pytest
import requests

BASE_URL = os.environ.get("REACT_APP_BACKEND_URL", "https://meta-inbound-chat.preview.emergentagent.com").rstrip("/")
API = f"{BASE_URL}/api"
SALON_ID_LOGIN = os.environ.get("TEST_SALON_IDENTIFIER", "admin")
SALON_PW = os.environ.get("TEST_SALON_PASSWORD", "salon123")
OWNER_MOBILE = os.environ.get("TEST_PLATFORM_MOBILE", "7503070727")
OWNER_PASSWORD = os.environ.get("TEST_PLATFORM_PASSWORD", "OwnerSecure#7503")
PLATFORM_PNID = os.environ.get("META_WA_PHONE_NUMBER_ID", "unmapped-platform-number")


@pytest.fixture(scope="module")
def salon():
    r = requests.post(f"{API}/salon/users/login", json={"identifier": SALON_ID_LOGIN, "password": SALON_PW}, timeout=15)
    assert r.status_code == 200, r.text
    b = r.json()
    return {"id": b["salon_id"], "h": {"Authorization": f"Bearer {b['access_token']}"}}


@pytest.fixture(scope="module")
def owner():
    r = requests.post(f"{API}/platform/auth/login-password", json={"mobile": OWNER_MOBILE, "password": OWNER_PASSWORD}, timeout=15)
    assert r.status_code == 200, r.text
    b = r.json()
    return {"Authorization": f"Bearer {next(b[k] for k in ('token', 'access_token', 'jwt') if k in b)}"}


def _phone():
    return "98" + "".join(random.choice("0123456789") for _ in range(8))


def _webhook(pnid, from_digits, text, wamid=None, name="Riya", context_id=None):
    msg = {"from": from_digits, "id": wamid or f"wamid.{uuid.uuid4().hex}", "timestamp": "1765500000", "type": "text", "text": {"body": text}}
    msg.pop("timestamp")  # use server time so the 24h window is open
    if context_id:
        msg["context"] = {"id": context_id}
    return {"object": "whatsapp_business_account", "entry": [{"changes": [{"value": {
        "messaging_product": "whatsapp", "metadata": {"phone_number_id": pnid},
        "contacts": [{"wa_id": from_digits, "profile": {"name": name}}], "messages": [msg]}}]}]}


def test_requires_platform_login(salon):
    assert requests.get(f"{API}/platform/wa-inbox/threads", timeout=15).status_code in (401, 403)
    assert requests.get(f"{API}/platform/wa-inbox/threads", headers=salon["h"], timeout=15).status_code == 401


def test_salon_send_then_customer_reply_then_admin_reply(salon, owner):
    p10 = _phone(); e164 = "+91" + p10
    # 1) salon (no own WhatsApp connection) messages a guest -> lands in the platform inbox, tagged with the salon
    r = requests.post(f"{API}/salons/{salon['id']}/conversations/{p10}/send", headers=salon["h"],
                      json={"text": "Your appointment is confirmed for 5 pm"}, timeout=20)
    assert r.status_code == 200, r.text
    msgs = requests.get(f"{API}/platform/wa-inbox/threads/{e164}/messages", headers=owner, timeout=15).json()
    out = [m for m in msgs["messages"] if m["direction"] == "out"]
    assert out and out[-1]["text"] == "Your appointment is confirmed for 5 pm"
    assert out[-1]["salon_id"] == salon["id"] and out[-1]["salon_name"] and out[-1]["sent_by"] == "salon"
    assert msgs["thread"]["window_open"] is False

    # 2) the customer replies to the default number -> stored (was dropped before), linked to that salon
    before = requests.get(f"{API}/platform/wa-inbox/summary", headers=owner, timeout=15).json()["unread_threads"]
    r = requests.post(f"{API}/webhooks/whatsapp", json=_webhook(PLATFORM_PNID, "91" + p10, "Can I come at 6 instead?"), timeout=15)
    assert r.status_code == 200
    t = requests.get(f"{API}/platform/wa-inbox/threads", headers=owner, params={"q": p10}, timeout=15).json()["threads"]
    assert len(t) == 1 and t[0]["unread_count"] == 1 and t[0]["customer_name"] == "Riya" and t[0]["needs_reply"]
    assert t[0]["window_open"] and salon["id"] in t[0]["salon_ids"]
    assert requests.get(f"{API}/platform/wa-inbox/summary", headers=owner, timeout=15).json()["unread_threads"] == before + 1
    msgs = requests.get(f"{API}/platform/wa-inbox/threads/{e164}/messages", headers=owner, timeout=15).json()["messages"]
    inbound = [m for m in msgs if m["direction"] == "in"][-1]
    assert inbound["text"] == "Can I come at 6 instead?" and inbound["salon_id"] == salon["id"]
    # filter by salon / unread
    ids = {x["customer_phone"] for x in requests.get(f"{API}/platform/wa-inbox/threads", headers=owner, params={"salon_id": salon["id"], "view": "unread"}, timeout=15).json()["threads"]}
    assert e164 in ids

    # 3) mark read
    assert requests.post(f"{API}/platform/wa-inbox/threads/{e164}/read", headers=owner, timeout=15).status_code == 200
    t = requests.get(f"{API}/platform/wa-inbox/threads", headers=owner, params={"q": p10}, timeout=15).json()["threads"][0]
    assert t["unread_count"] == 0

    # 4) owner replies inside the 24h window -> tagged as platform admin
    r = requests.post(f"{API}/platform/wa-inbox/send", headers=owner, json={"to": e164, "text": "Yes, 6 pm works. See you!"}, timeout=20)
    assert r.status_code == 200, r.text
    m = r.json()["message"]
    assert m["sent_by"] == "platform_admin" and m["salon_id"] is None and m["admin_name"] and m["text"] == "Yes, 6 pm works. See you!"
    t = requests.get(f"{API}/platform/wa-inbox/threads", headers=owner, params={"q": p10}, timeout=15).json()["threads"][0]
    assert t["last_direction"] == "out" and not t["needs_reply"]


def test_free_text_blocked_outside_window_template_allowed(owner):
    e164 = "+91" + _phone()
    r = requests.post(f"{API}/platform/wa-inbox/send", headers=owner, json={"to": e164, "text": "Hello"}, timeout=15)
    assert r.status_code == 409
    r = requests.post(f"{API}/platform/wa-inbox/send", headers=owner,
                      json={"to": e164, "template_name": "booking_reminder", "lang_code": "en", "params": ["Riya", "5 pm"]}, timeout=20)
    assert r.status_code == 200, r.text
    m = r.json()["message"]
    assert m["kind"] == "template" and m["template_name"] == "booking_reminder" and "Riya" in m["text"]
    assert requests.post(f"{API}/platform/wa-inbox/send", headers=owner, json={"to": "123", "text": "x"}, timeout=15).status_code == 400


def test_salon_own_number_messages_stay_out(salon, owner):
    """A message to a salon's OWN connected number goes to that salon's chat, not the platform inbox."""
    from pymongo import MongoClient
    db = MongoClient(os.environ.get("MONGO_URL", "mongodb://localhost:27017"))[os.environ.get("DB_NAME", "guidedb")]
    own = f"own-{uuid.uuid4().hex[:8]}"
    db.salon_channel_connections.insert_one({"salon_id": salon["id"], "provider": "meta", "phone_number_id": own, "connected": False})
    try:
        p10 = _phone()
        requests.post(f"{API}/webhooks/whatsapp", json=_webhook(own, "91" + p10, "hi salon"), timeout=15)
        t = requests.get(f"{API}/platform/wa-inbox/threads", headers=owner, params={"q": p10}, timeout=15).json()["threads"]
        assert t == []
    finally:
        db.salon_channel_connections.delete_one({"phone_number_id": own})


def test_delivery_status_updates_ticks():
    """In-process: Meta status events move sent -> delivered -> read, never backwards; failures keep the reason."""
    asyncio.run(_status_case())


async def _status_case():
    from motor.motor_asyncio import AsyncIOMotorClient
    import platform_whatsapp_inbox as inbox

    db = AsyncIOMotorClient(os.environ.get("MONGO_URL", "mongodb://localhost:27017"))[f"test_wainbox_{uuid.uuid4().hex[:6]}"]
    inbox.init_platform_wa_inbox(db=db)
    try:
        await inbox.record_outgoing({"to": "919800000001", "type": "text", "text": {"body": "hi"}}, {"status": "sent", "message_id": "w1"}, None)
        await inbox.record_outgoing({"to": "919800000001", "type": "template", "template": {"name": "promo"}}, {"status": "sent", "message_id": "w2"}, None)
        await inbox.record_webhook_value({"statuses": [{"id": "w1", "status": "read"}, {"id": "w1", "status": "delivered"},
                                                       {"id": "w2", "status": "failed", "errors": [{"title": "Re-engagement message"}]}]})
        w1 = await db.platform_wa_messages.find_one({"wamid": "w1"})
        w2 = await db.platform_wa_messages.find_one({"wamid": "w2"})
        assert w1["status"] == "read" and w1["sent_by"] == "system"
        assert w2["status"] == "failed" and w2["error"] == "Re-engagement message"
        t = await db.platform_wa_threads.find_one({"customer_phone": "+919800000001"})
        assert t["last_status"] == "failed" and t["message_count"] == 2
        # a reply quoting w2 is linked by context id even without salon on w2
        await inbox.record_webhook_value({"contacts": [], "messages": [{"from": "919800000001", "id": "in1", "type": "button", "button": {"text": "Stop"}, "context": {"id": "w2"}}]})
        m = await db.platform_wa_messages.find_one({"wamid": "in1"})
        assert m["text"] == "Stop" and m["reply_to_wamid"] == "w2"
    finally:
        await db.client.drop_database(db.name)


def test_connection_check_logs_every_webhook_call(salon, owner):
    """Each webhook call is logged with where its messages went; the check shows it."""
    from pymongo import MongoClient
    db = MongoClient(os.environ.get("MONGO_URL", "mongodb://localhost:27017"))[os.environ.get("DB_NAME", "guidedb")]
    own = f"own-{uuid.uuid4().hex[:8]}"
    db.salon_channel_connections.insert_one({"salon_id": salon["id"], "provider": "meta", "phone_number_id": own, "status": "connected"})
    try:
        p1, p2 = _phone(), _phone()
        requests.post(f"{API}/webhooks/whatsapp", json=_webhook(PLATFORM_PNID, "91" + p1, "hi platform"), timeout=15)
        requests.post(f"{API}/webhooks/whatsapp", json=_webhook(own, "91" + p2, "hi salon"), timeout=15)
        d = requests.get(f"{API}/platform/wa-inbox/diagnostics", headers=owner, timeout=15).json()
        assert d["last_webhook_at"] and d["webhooks_24h"] >= 2 and d["messages_24h"] >= 2
        changes = [c for h in d["recent"][:2] for c in h["changes"]]
        routed = {c["routed_to"] for c in changes}
        assert "platform" in routed and salon["id"] in routed
        salon_change = next(c for c in changes if c["routed_to"] == salon["id"])
        assert "salon's own chat" in salon_change["routed_label"] and salon_change["phone_number_id"].startswith("…")
        assert any(n["salon_id"] == salon["id"] for n in d["salon_numbers"])
        assert any(m["text"] == "hi salon" for m in d["salon_inbound"])
        assert d["callback_url"].endswith("/api/webhooks/whatsapp")
        assert requests.get(f"{API}/platform/wa-inbox/diagnostics", headers=salon["h"], timeout=15).status_code == 401
    finally:
        db.salon_channel_connections.delete_one({"phone_number_id": own})
