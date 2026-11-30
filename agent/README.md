# heater-agent (Werkstatt-PC)

Läuft dauerhaft auf dem Werkstatt-PC und hat drei Aufgaben:
- die Bluetooth-Verbindung zu den Heizungen halten,
- die Sicherheitsregeln lokal durchsetzen,
- Zustand und Befehle mit dem Server austauschen, per HTTP (Standard) oder optional per MQTT.

Die Sicherheitsregeln greifen auch, wenn der Server nicht erreichbar ist.

## Installation

```bash
cd agent
python3 -m venv .venv
.venv/bin/pip install -e .
cp ../deploy/werkstatt/.env.example .env    # ausfüllen
set -a; . ./.env; set +a                    # Variablen laden
.venv/bin/heater-agent -v
```

Konfiguration über Umgebungsvariablen (siehe `deploy/werkstatt/.env.example`).
Alternativ geht `-c config.yaml` (Vorlage `config.example.yaml`). Umgebungsvariablen haben Vorrang.

In Docker: siehe `deploy/werkstatt/`. Ohne Docker als Dienst: `heater-agent.service` nach `/etc/systemd/system/` kopieren und die Pfade/den Benutzer anpassen.
Dann `systemctl enable --now heater-agent` ausführen. Der Benutzer braucht Zugriff auf Bluetooth (Gruppe `bluetooth`).

**Hinweis:** Solange der Agent verbunden ist, kann sich die Sunster-App nicht verbinden. Die Heizung akzeptiert nur eine Verbindung.

## Verbindung zum Server

**HTTP (Standard, `TRANSPORT=http`).** Der Agent stellt nur ausgehende Verbindungen her:

| Anfrage | Zweck |
|---|---|
| `GET {SERVER_URL}/agent/commands?wait=25` | Befehle abholen (Long-Polling) |
| `POST {SERVER_URL}/agent/publish` `{"topic", "payload"}` | Zustand, Antworten und Alarme melden |

Jede Anfrage trägt `Authorization: Bearer <AGENT_TOKEN>`. Ist der Server nicht erreichbar, laufen Abfrage und Sicherheitsregeln weiter. Alarme werden nachgereicht.

**MQTT (optional, `TRANSPORT=mqtt`).** Dieselben Nachrichten laufen über einen Broker (Präfix `werkstatt`):

| Thema | Richtung | Inhalt |
|---|---|---|
| `werkstatt/agent/status` | Agent → | `online` / `offline` (retained, Last Will) |
| `werkstatt/heater/<id>/state` | Agent → | JSON-Zustand (retained) |
| `werkstatt/heater/<id>/cmd` | → Agent | Befehl (JSON) |
| `werkstatt/heater/<id>/ack` | Agent → | `{"id", "ok", "message"}` |
| `werkstatt/alarm` | Agent → | `{"level", "heater", "message", "ts"}` |

Befehle:
```json
{"id": "abc", "action": "start", "mode": "vollgas", "minutes": 120, "ts": 1764090000}
{"id": "abc", "action": "start", "mode": "temperatur", "temp": 22, "minutes": 120}
{"id": "abc", "action": "start", "mode": "lueften", "level": 5, "minutes": 60}
{"id": "abc", "action": "extend", "minutes": 60}
{"id": "abc", "action": "stop"}
{"action": "refresh"}
```
Ist `ts` gesetzt und der Befehl älter als 60 s, wird er ignoriert.

## Sicherheitsregeln (`heater_agent/safety.py`)

- Jeder Start hat eine Laufzeitgrenze (Standard 120 min, maximal 240 min). Das gilt auch für Starts per App.
  15 min vorher kommt eine Erinnerung (`alarm` mit `level: reminder`). Mit `extend` lässt sich ohne Neustart verlängern; die 240 min gelten ab dem Zeitpunkt der Verlängerung.
- Optional, nur mit MQTT und externem Sensor (`CO_TOPIC`): CO ab 50 ppm schaltet alle Heizungen AUS. Starts sind gesperrt, bis der Wert unter 20 ppm fällt. Sunster-Heizungen haben keinen eigenen CO-Sensor.
- Kein Start bei Fehlercode oder während der Abkühlphase.
- Vollgas geht AUS, sobald der Raum 30 °C erreicht.

## Tests

```bash
.venv/bin/pip install -e ".[dev]"
.venv/bin/pytest
```
Die Protokolltests verwenden echte, aufgezeichnete Pakete der Heizung.
