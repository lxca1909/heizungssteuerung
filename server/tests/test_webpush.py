"""Web Push: Schlüssel, Abos, echte Verschlüsselung (gegen einen lokalen Push-Empfänger)."""
import base64
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import http_ece
import httpx
import pytest
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from app.auth import hash_password
from app.db import Database
from app.hub import Hub
from app.main import create_app
from app.notify import Notifier
from app.settings import Settings
from app.webpush import WebPushSender

from .test_server import PW


def b64u(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


class PushReceiver:
    """Lokaler „Push-Dienst“: nimmt verschlüsselte Nachrichten an (oder antwortet 410)."""

    def __init__(self, status=201):
        self.requests = []
        receiver = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                body = self.rfile.read(int(self.headers["Content-Length"]))
                receiver.requests.append(({k.lower(): v for k, v in self.headers.items()}, body))
                self.send_response(status)
                self.end_headers()

            def log_message(self, *a):
                pass

        self.server = HTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}/push/abc"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()


def device_keys():
    """Schlüssel eines „Browsers“ (p256dh/auth) wie bei pushManager.subscribe()."""
    priv = ec.generate_private_key(ec.SECP256R1())
    pub = priv.public_key().public_bytes(Encoding.X962, PublicFormat.UncompressedPoint)
    auth = os.urandom(16)
    return priv, b64u(pub), b64u(auth), auth


def test_vapid_key_generated_once(tmp_path):
    db = Database(str(tmp_path / "t.db"))
    a = WebPushSender(db, tmp_path / "vapid.pem", "https://heizung.example.com")
    b = WebPushSender(db, tmp_path / "vapid.pem", "https://heizung.example.com")
    assert a.public_key == b.public_key and len(a.public_key) == 87      # 65 Byte, base64url
    assert oct((tmp_path / "vapid.pem").stat().st_mode & 0o777) == "0o600"


async def test_real_encrypted_push_and_expired_subscription(tmp_path):
    db = Database(str(tmp_path / "t.db"))
    sender = WebPushSender(db, tmp_path / "vapid.pem", "https://heizung.example.com")
    ok_rx, gone_rx = PushReceiver(201), PushReceiver(410)
    try:
        priv, p256dh, auth_b64, auth = device_keys()
        db.add_push_subscription(ok_rx.url, p256dh, auth_b64, "luca")
        _, p2, a2, _ = device_keys()
        db.add_push_subscription(gone_rx.url, p2, a2, "luca")

        sent = await sender.send("Heizung 1", "Geht um 14:30 aus – verlängern?", "reminder", heater="1")
        assert sent == 1
        headers, body = ok_rx.requests[0]
        assert headers["content-encoding"] == "aes128gcm" and headers["urgency"] == "high"
        assert headers["authorization"].startswith("vapid t=")
        # Wie der Browser: mit dem privaten Geräteschlüssel entschlüsseln
        plain = json.loads(http_ece.decrypt(body, private_key=priv, auth_secret=auth, version="aes128gcm"))
        assert plain == {"title": "Heizung 1", "body": "Geht um 14:30 aus – verlängern?", "level": "reminder",
                         "heater": "1", "tag": "reminder-1"}
        # 410 Gone -> Abo wird entfernt
        assert [s["endpoint"] for s in db.push_subscriptions()] == [ok_rx.url]
    finally:
        ok_rx.close()
        gone_rx.close()


async def test_notifier_sends_webpush_and_survives_errors(tmp_path):
    class Boom:
        async def send(self, *a, **k):
            raise RuntimeError("kaputt")

    await Notifier(None, webpush=Boom()).send("t", "m", "error")   # darf nicht werfen


# ------------------------------------------------------------------ API
@pytest.fixture
def push_app(tmp_path):
    settings = Settings(transport="mqtt", secret_key="x" * 40, users=f"luca:{hash_password(PW)}",
                        db_path=str(tmp_path / "t.db"), cookie_secure=False, public_url="https://heizung.example.com")
    return create_app(settings, start_mqtt=False), tmp_path


def client(app):
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")


async def test_push_api(push_app):
    app, tmp_path = push_app
    async with client(app) as c:
        assert (await c.get("/api/push/key")).status_code == 401
        await c.post("/api/login", json={"username": "luca", "password": PW})
        key = (await c.get("/api/push/key")).json()["key"]
        assert key and (tmp_path / "vapid_private.pem").exists()

        _, p256dh, auth, _ = device_keys()
        sub = {"endpoint": "https://push.example.com/abc", "keys": {"p256dh": p256dh, "auth": auth}}
        assert (await c.post("/api/push/subscribe", json=sub)).json() == {"ok": True}
        bad = {"endpoint": "http://unsicher.example.com/x", "keys": sub["keys"]}
        assert (await c.post("/api/push/subscribe", json=bad)).status_code == 422
        hub = app.state.hub
        assert [s["user"] for s in hub.db.push_subscriptions()] == ["luca"]
        assert (await c.post("/api/push/unsubscribe", json={"endpoint": sub["endpoint"]})).json() == {"ok": True}
        assert hub.db.push_subscriptions() == []
        r = await c.post("/api/push/test")
        assert r.json() == {"ok": False, "sent": 0}


async def test_push_disabled_without_https_public_url(tmp_path):
    settings = Settings(transport="mqtt", secret_key="x" * 40, users=f"luca:{hash_password(PW)}",
                        db_path=str(tmp_path / "t.db"), cookie_secure=False, public_url=None)
    app = create_app(settings, start_mqtt=False)
    async with client(app) as c:
        await c.post("/api/login", json={"username": "luca", "password": PW})
        assert (await c.get("/api/push/key")).json() == {"key": None}
        assert (await c.post("/api/push/test")).status_code == 503
