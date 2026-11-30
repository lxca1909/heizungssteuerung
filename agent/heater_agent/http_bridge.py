"""HTTP-Anbindung an den Server (Standard). Nur ausgehende Verbindungen vom Werkstatt-PC.

- Zustand/Alarme/Antworten:  POST {SERVER_URL}/agent/publish  {"topic": "...", "payload": {...}}
- Befehle (Long-Polling):    GET  {SERVER_URL}/agent/commands?wait=25
- Authentifizierung:         Authorization: Bearer <AGENT_TOKEN>

Ist der Server nicht erreichbar, laufen Heizungsabfrage und Sicherheitsregeln einfach
weiter. Alarme und Antworten werden zwischengespeichert und nachgereicht; der
Zustand wird beim Wiederverbinden komplett neu gesendet.
"""
from __future__ import annotations

import asyncio
import json
import logging
import time
from collections import deque
from typing import Any

import httpx

from .agent import Agent

log = logging.getLogger(__name__)


class HttpBridge:
    def __init__(
        self,
        server_url: str,
        token: str,
        poll_wait_s: float = 25.0,
        verify_tls: bool = True,
        transport: httpx.AsyncBaseTransport | None = None,
        min_poll_interval_s: float = 1.0,
    ) -> None:
        if not token:
            raise ValueError("AGENT_TOKEN fehlt")
        self.server_url = server_url.rstrip("/")
        self._token = token
        self.poll_wait_s = poll_wait_s
        self._verify = verify_tls
        self._transport = transport  # für Tests
        # Antwortet der Server sofort (statt zu warten), nicht im Dauerfeuer nachfragen.
        self.min_poll_interval_s = min_poll_interval_s
        self._client: httpx.AsyncClient | None = None
        self.online = False
        self._pending: deque[dict[str, Any]] = deque(maxlen=200)

    def _make_client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            base_url=self.server_url,
            headers={"Authorization": f"Bearer {self._token}"},
            timeout=httpx.Timeout(10.0, read=self.poll_wait_s + 15.0),
            verify=self._verify,
            transport=self._transport,
        )

    async def publish(self, suffix: str, payload: Any, retain: bool = False) -> None:
        body = {"topic": suffix, "payload": payload}
        if not self.online or self._client is None:
            if not retain:  # Zustand (retain) wird beim Wiederverbinden ohnehin neu gesendet
                self._pending.append(body)
            return
        try:
            r = await self._client.post("/agent/publish", json=body)
            r.raise_for_status()
        except httpx.HTTPError as err:
            log.debug("publish fehlgeschlagen: %s", err)
            if not retain:
                self._pending.append(body)

    async def _flush_pending(self) -> None:
        assert self._client is not None
        while self._pending:
            body = self._pending[0]
            r = await self._client.post("/agent/publish", json=body)
            r.raise_for_status()
            self._pending.popleft()

    async def run(self, agent: Agent) -> None:
        backoff = 2.0
        async with self._make_client() as client:
            self._client = client
            while True:
                started = time.monotonic()
                try:
                    # Erste Anfrage ohne Warten: Server sofort erreichen und Zustand senden,
                    # danach Long-Polling.
                    wait = self.poll_wait_s if self.online else 0
                    r = await client.get("/agent/commands", params={"wait": wait})
                    if r.status_code == 401:
                        raise PermissionError("Server lehnt AGENT_TOKEN ab")
                    r.raise_for_status()
                    commands = r.json().get("commands", [])
                    if not self.online:
                        self.online = True
                        log.info("Server erreichbar (%s)", self.server_url)
                        await agent.publish_all()
                        await self._flush_pending()
                    backoff = 2.0
                    for item in commands:
                        # Befehle parallel abarbeiten, Long-Polling läuft sofort weiter.
                        asyncio.create_task(agent.handle_command(str(item["heater"]), json.dumps(item["cmd"])))
                    rest = self.min_poll_interval_s - (time.monotonic() - started)
                    await asyncio.sleep(rest if rest > 0 and not commands else 0)
                except (httpx.HTTPError, ValueError, KeyError, PermissionError) as err:
                    if self.online:
                        log.warning("Server nicht erreichbar: %s", err or type(err).__name__)
                    elif isinstance(err, PermissionError):
                        log.error("%s – bitte Token in beiden .env prüfen", err)
                    self.online = False
                    await asyncio.sleep(backoff)
                    backoff = min(backoff * 2, 60.0)
