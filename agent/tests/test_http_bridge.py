import asyncio
import json

import httpx

from heater_agent.agent import Agent, HeaterWorker
from heater_agent.http_bridge import HttpBridge
from heater_agent.safety import Safety
from heater_agent.sunster import SunsterHeater

from .fakes import ADDRESS, SimHeater, client_factory


class FakeServer:
    """Minimaler Server: liefert Befehle per Long-Poll, sammelt Veröffentlichungen."""

    def __init__(self, token="geheim"):
        self.token = token
        self.commands: list[dict] = []
        self.published: list[dict] = []
        self.down = False
        self.polls = 0

    def handler(self, request: httpx.Request) -> httpx.Response:
        if self.down:
            raise httpx.ConnectError("Server weg", request=request)
        if request.headers.get("authorization") != f"Bearer {self.token}":
            return httpx.Response(401)
        if request.url.path == "/agent/commands":
            self.polls += 1
            cmds, self.commands = self.commands, []
            return httpx.Response(200, json={"commands": cmds})
        if request.url.path == "/agent/publish":
            self.published.append(json.loads(request.content))
            return httpx.Response(200, json={"ok": True})
        return httpx.Response(404)


def build(server: FakeServer, token="geheim"):
    sim = SimHeater()
    bridge = HttpBridge("http://server", token, poll_wait_s=0, transport=httpx.MockTransport(server.handler),
                        min_poll_interval_s=0.05)
    safety = Safety()
    worker = HeaterWorker("1", "Vorne", SunsterHeater(ADDRESS, 1234, client_factory(sim), timeout=1),
                          safety, bridge.publish, 15)
    return sim, bridge, worker, Agent([worker], safety, bridge.publish)


async def wait_for(cond, timeout=5.0):
    for _ in range(int(timeout / 0.05)):
        if cond():
            return
        await asyncio.sleep(0.05)
    raise AssertionError("Bedingung nicht erfüllt")


async def test_command_via_long_poll_and_ack():
    server = FakeServer()
    sim, bridge, worker, agent = build(server)
    await worker.poll_once()                      # Zustand bekannt, aber noch offline -> nicht gesendet
    task = asyncio.create_task(bridge.run(agent))
    try:
        await wait_for(lambda: bridge.online)
        await wait_for(lambda: any(p["topic"] == "heater/1/state" for p in server.published))
        server.commands.append({"heater": "1", "cmd": {"id": "c1", "action": "start", "mode": "vollgas"}})
        await wait_for(lambda: any(p["topic"] == "heater/1/ack" for p in server.published))
        ack = next(p["payload"] for p in server.published if p["topic"] == "heater/1/ack")
        assert ack["id"] == "c1" and ack["ok"], ack
        assert sim.run_state == 2 and sim.mode == 4
    finally:
        task.cancel()


async def test_alarms_are_buffered_while_offline():
    server = FakeServer()
    server.down = True
    sim, bridge, worker, agent = build(server)
    await worker.alarm("warning", "Sicherheitsabschaltung: Test")   # Server weg -> zwischenspeichern
    task = asyncio.create_task(bridge.run(agent))
    try:
        await asyncio.sleep(0.2)
        assert not bridge.online and server.published == []
        server.down = False
        await wait_for(lambda: any(p["topic"] == "alarm" for p in server.published), timeout=8)
        alarm = next(p["payload"] for p in server.published if p["topic"] == "alarm")
        assert "Sicherheitsabschaltung" in alarm["message"]
    finally:
        task.cancel()


async def test_wrong_token_stays_offline():
    server = FakeServer()
    sim, bridge, worker, agent = build(server, token="falsch")
    task = asyncio.create_task(bridge.run(agent))
    try:
        await asyncio.sleep(0.3)
        assert not bridge.online and server.published == []
    finally:
        task.cancel()


async def test_first_poll_does_not_wait():
    """Beim (Wieder-)Verbinden sofort melden, nicht erst nach dem Long-Poll."""
    server = FakeServer()
    waits = []
    orig = server.handler

    def handler(request):
        if request.url.path == "/agent/commands":
            waits.append(request.url.params.get("wait"))
        return orig(request)

    sim, bridge, worker, agent = build(server)
    bridge.poll_wait_s = 25
    bridge._transport = httpx.MockTransport(handler)
    task = asyncio.create_task(bridge.run(agent))
    try:
        await wait_for(lambda: len(waits) >= 2)
        assert waits[0] == "0" and waits[1] == "25"
    finally:
        task.cancel()
