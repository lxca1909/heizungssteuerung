"""Web Push: Benachrichtigungen direkt an die installierte WebApp (ohne Zusatz-App).

Das VAPID-Schlüsselpaar wird beim ersten Start erzeugt und im Datenverzeichnis
gespeichert. Geräte abonnieren über die WebApp; abgelaufene Abos (HTTP 404/410)
werden automatisch entfernt.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
from pathlib import Path
from typing import Any

from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from py_vapid import Vapid02, b64urlencode
from pywebpush import WebPushException, webpush

from .db import Database

log = logging.getLogger(__name__)

URGENCY = {"critical": "high", "error": "high", "reminder": "high", "warning": "normal", "info": "low"}


class WebPushSender:
    def __init__(self, db: Database, key_path: str | Path, subject: str) -> None:
        self.db = db
        self.subject = subject  # "https://…" oder "mailto:…" (Pflichtangabe für VAPID)
        self.key_path = Path(key_path)
        if self.key_path.exists():
            self.vapid = Vapid02.from_file(str(self.key_path))
        else:
            self.vapid = Vapid02()
            self.vapid.generate_keys()
            self.key_path.parent.mkdir(parents=True, exist_ok=True)
            self.vapid.save_key(str(self.key_path))
            os.chmod(self.key_path, 0o600)
            log.info("Neues VAPID-Schlüsselpaar erzeugt: %s", self.key_path)
        raw = self.vapid.public_key.public_bytes(Encoding.X962, PublicFormat.UncompressedPoint)
        self.public_key = b64urlencode(raw)

    def _send_one(self, sub: dict[str, Any], payload: str, urgency: str) -> bool:
        """True = zugestellt; entfernt abgelaufene Abos."""
        info = {"endpoint": sub["endpoint"], "keys": {"p256dh": sub["p256dh"], "auth": sub["auth"]}}
        try:
            webpush(info, payload, vapid_private_key=self.vapid, vapid_claims={"sub": self.subject},
                    ttl=3600, headers={"Urgency": urgency}, timeout=10)
            return True
        except WebPushException as err:
            status = getattr(err.response, "status_code", None)
            if status in (404, 410):
                log.info("Push-Abo abgelaufen, entferne es (%s)", status)
                self.db.remove_push_subscription(sub["endpoint"])
            else:
                log.warning("Web Push fehlgeschlagen (%s): %s", status, err)
            return False
        except Exception as err:  # noqa: BLE001 - Netzwerkfehler o. ä. dürfen nichts blockieren
            log.warning("Web Push fehlgeschlagen: %s", err)
            return False

    async def send(self, title: str, message: str, level: str = "info", heater: str | None = None,
                   user: str | None = None) -> int:
        subs = await asyncio.to_thread(self.db.push_subscriptions, user)
        if not subs:
            return 0
        payload = json.dumps({"title": title, "body": message, "level": level, "heater": heater,
                              "tag": f"{level}-{heater or 'werkstatt'}"}, ensure_ascii=False)
        urgency = URGENCY.get(level, "normal")
        results = await asyncio.gather(*(asyncio.to_thread(self._send_one, s, payload, urgency) for s in subs))
        return sum(results)
