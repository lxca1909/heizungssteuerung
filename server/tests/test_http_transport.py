"""TRANSPORT=http: Agent meldet sich per POST und holt Befehle per Long-Polling."""
import asyncio

import httpx
import pytest

from app.auth import hash_password
from app.db import Database
from app.hub import Hub
from app.main import create_app
from app.settings import Settings

from .test_server import PW, STATE, FakeNotifier

TOKEN = "t" * 40
H = {"Authorization": f"Bearer {TOKEN}"}


class Clock:
    def __init__(self):
        self.t = 1_000_000.0

    def __call__(self):
        return self.t


@pytest.fixture
def http_env(tmp_path):
    settings = Settings(transport="http", agent_token=TOKEN, secret_key="x" * 40,
                        users=f"luca:{hash_password(PW)}", db_path=str(tmp_path / "t.db"), cookie_secure=False)
    clock = Clock()
    notifier = FakeNotifier()
    hub = Hub(Database(settings.db_path), notifier, "werkstatt", command_timeout_s=3, clock=clock,
              transport="http", agent_timeout_s=60)
    app = create_app(settings, hub, start_mqtt=False)
    return app, hub, clock, notifier


def client(app):
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")


def test_http_requires_agent_token(tmp_path):
    with pytest.raises(RuntimeError, match="AGENT_TOKEN"):
        create_app(Settings(transport="http", agent_token="kurz", secret_key="x" * 40,
                            users=f"luca:{hash_password(PW)}", db_path=str(tmp_path / "t.db")), start_mqtt=False)


async def test_agent_auth(http_env):
    app, hub, *_ = http_env
    async with client(app) as c:
        assert (await c.get("/agent/commands", params={"wait": 0})).status_code == 401
        bad = {"Authorization": "Bearer " + "x" * 40}
        assert (await c.post("/agent/publish", headers=bad, json={"topic": "alarm", "payload": {}})).status_code == 401
        assert hub.agent_online is None
        r = await c.get("/agent/commands", params={"wait": 0}, headers=H)
        assert r.status_code == 200 and r.json() == {"commands": []}
        assert hub.agent_online is True


async def test_publish_state_and_topic_whitelist(http_env):
    app, hub, *_ = http_env
    async with client(app) as c:
        r = await c.post("/agent/publish", headers=H, json={"topic": "heater/1/state", "payload": STATE})
        assert r.status_code == 200
        assert hub.heaters["1"]["status"]["room_temp"] == 9.0
        for topic in ("heater/1/cmd", "agent/status", "../x", "heater/1/state/x"):
            r = await c.post("/agent/publish", headers=H, json={"topic": topic, "payload": {}})
            assert r.status_code == 422, topic


async def test_command_roundtrip_via_long_poll(http_env):
    app, hub, *_ = http_env
    async with client(app) as c:
        await c.post("/agent/publish", headers=H, json={"topic": "heater/1/state", "payload": STATE})
        await c.post("/api/login", json={"username": "luca", "password": PW})

        async def fake_agent():
            r = await c.get("/agent/commands", params={"wait": 5}, headers=H)
            item = r.json()["commands"][0]
            await c.post("/agent/publish", headers=H, json={
                "topic": f"heater/{item['heater']}/ack",
                "payload": {"id": item["cmd"]["id"], "ok": True, "message": "Läuft (Vollgas)"}})
            return item

        agent = asyncio.create_task(fake_agent())
        await asyncio.sleep(0.1)  # Agent wartet bereits (Long-Poll)
        r = await c.post("/api/heater/1/start", json={"mode": "vollgas", "minutes": 30})
        item = await agent
        assert r.status_code == 200 and r.json() == {"ok": True, "message": "Läuft (Vollgas)"}
        assert item["heater"] == "1" and item["cmd"]["action"] == "start" and item["cmd"]["minutes"] == 30


async def test_agent_timeout_marks_offline(http_env):
    app, hub, clock, notifier = http_env
    async with client(app) as c:
        await c.get("/agent/commands", params={"wait": 0}, headers=H)
        await c.post("/agent/publish", headers=H, json={"topic": "heater/1/state", "payload": STATE})
        clock.t += 30
        await hub.check_agent_timeout()
        assert hub.agent_online is True
        clock.t += 31
        await hub.check_agent_timeout()
        assert hub.agent_online is False
        assert ("Werkstatt", "Werkstatt-PC ist offline", "error") in notifier.sent
        await c.post("/api/login", json={"username": "luca", "password": PW})
        r = await c.post("/api/heater/1/stop")
        assert r.status_code == 503
        await c.get("/agent/commands", params={"wait": 0}, headers=H)   # meldet sich wieder
        assert hub.agent_online is True
        assert any("wieder online" in m for _, m, _ in notifier.sent)


async def test_agent_endpoints_disabled_in_mqtt_mode(tmp_path):
    settings = Settings(transport="mqtt", secret_key="x" * 40, users=f"luca:{hash_password(PW)}",
                        db_path=str(tmp_path / "t.db"), cookie_secure=False)
    app = create_app(settings, start_mqtt=False)
    async with client(app) as c:
        assert (await c.get("/agent/commands", headers=H)).status_code == 404


async def test_zombie_poll_does_not_steal_commands(http_env):
    """Eine alte, noch wartende Abfrage (Agent neu gestartet) darf keinen Befehl verschlucken."""
    app, hub, *_ = http_env
    hub.clock = __import__("time").time
    zombie = asyncio.create_task(hub.agent_poll(5))          # alte Verbindung, wartet noch
    await asyncio.sleep(0.05)
    fresh = asyncio.create_task(hub.agent_poll(5))           # Agent neu verbunden
    await asyncio.sleep(0.05)
    await hub._outbox.put({"heater": "1", "cmd": {"id": "x"}})
    assert await asyncio.wait_for(fresh, 3) == [{"heater": "1", "cmd": {"id": "x"}}]
    assert await asyncio.wait_for(zombie, 3) == []


async def test_disconnected_poll_requeues_command(http_env):
    app, hub, *_ = http_env
    hub.clock = __import__("time").time

    async def gone():
        return True

    await hub._outbox.put({"heater": "1", "cmd": {"id": "y"}})
    assert await hub.agent_poll(1, gone) == []                # Verbindung weg -> zurücklegen
    assert await hub.agent_poll(0.1) == [{"heater": "1", "cmd": {"id": "y"}}]
