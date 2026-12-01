# Deployment auf dem Server

Auf dem Server läuft die WebApp, als Standard über HTTP ohne weitere Dienste. Davor steht dein Reverse-Proxy (z. B. Caddy) mit HTTPS.
Optional kommt ein MQTT-Broker dazu (siehe unten).

## Wie der Werkstatt-PC den Server erreicht

Der Werkstatt-PC verbindet sich immer **selbst** zum Server. Er braucht weder offene Ports noch eine feste IP. Es gibt zwei Varianten:

| Variante | `AGENT_LISTEN` (Server) | `SERVER_URL` (Werkstatt) |
|---|---|---|
| **Mit WireGuard** (empfohlen) | WireGuard-IP des Servers, z. B. `10.8.0.1` | `http://10.8.0.1:8081` |
| **Ohne VPN** | `127.0.0.1` (Standard) | `https://heizung.example.com` |

In beiden Fällen schützt ein geheimer Token (`AGENT_TOKEN`) die Agent-Schnittstelle. Bei der WireGuard-Variante kannst du sie im Caddyfile zusätzlich vor dem Internet verstecken (`respond /agent/* 404`).

## 1. Repo holen und einrichten

```bash
git clone https://github.com/lxca1909/heizungssteuerung.git
cd heizungssteuerung/deploy
./setup.sh
```

`setup.sh` erledigt Folgendes:
- legt `.env` an,
- erzeugt `SECRET_KEY` und `AGENT_TOKEN`,
- zeigt an, was in die `.env` des Werkstatt-PCs gehört.

## 2. Login für die WebApp anlegen

```bash
docker compose build app
docker compose run --rm --no-deps app python -m app.hashpw <name>
```
Die ausgegebene Zeile `USERS=<name>:scrypt.…` in `.env` eintragen. Mehrere Benutzer trennst du mit Komma.

## 3. `.env` prüfen

- **`AGENT_LISTEN`:** siehe Tabelle oben. Die WireGuard-IP findest du mit `ip -4 addr show wg0`.
- **`PUBLIC_URL`:** die Adresse deiner WebApp (`https://…`). Sie ist auch nötig für die **Push-Benachrichtigungen**: Der Server erzeugt beim ersten Start selbst ein Schlüsselpaar (`vapid_private.pem` im Daten-Volume). Danach aktivierst du die Benachrichtigungen in der WebApp unter „Benachrichtigungen“ pro Gerät. **iPhone:** vorher über „Teilen → Zum Home-Bildschirm“ installieren und von dort öffnen.
- **`NTFY_URL`** (optional, zusätzlich): Push über die ntfy-App, zum Beispiel `https://ntfy.sh/<langes-zufälliges-wort>`.
  Das Thema ist öffentlich lesbar, wenn man den Namen kennt. Deshalb einen langen Zufallsnamen wählen oder ntfy selbst hosten.

## 4. Starten

```bash
docker compose up -d --build
docker compose logs -f
curl -s 127.0.0.1:8080/healthz      # {"ok":true,"transport":"http",...,"agent":null}
```
`agent` wird `true`, sobald sich der Werkstatt-PC meldet.

Bindest du `AGENT_LISTEN` an die WireGuard-IP, muss WireGuard vor Docker laufen. Sonst kann Docker den Port nicht öffnen. Dauerhaft lässt sich das so regeln:
```bash
sudo systemctl edit docker
# [Unit]
# After=wg-quick@wg0.service
# Wants=wg-quick@wg0.service
```

## 5. Caddy

Den Block aus `Caddyfile.snippet` in deinen Caddyfile übernehmen, die Domain anpassen und Caddy neu laden.

## 6. Werkstatt-PC verbinden

Siehe `deploy/werkstatt/README.md`. In die `.env` des Werkstatt-PCs kommen `SERVER_URL` und `AGENT_TOKEN`.

## Optional: MQTT statt HTTP

Wer schon einen MQTT-Broker nutzt oder Sensoren (z. B. ESPHome) einbinden will:
```bash
./setup.sh --mqtt          # setzt TRANSPORT=mqtt und COMPOSE_PROFILES=mqtt, erzeugt Broker-Zugänge
# WG_IP in .env setzen (darauf lauscht der Broker), dann:
docker compose up -d --build
```
Auf dem Werkstatt-PC dann `TRANSPORT=mqtt` und `MQTT_*` statt `SERVER_URL`/`AGENT_TOKEN` setzen.

## Ports im Überblick

| Dienst | Erreichbar über |
|---|---|
| WebApp | `127.0.0.1:APP_PORT` (8080), davor Caddy mit HTTPS |
| Agent-Schnittstelle | `AGENT_LISTEN:AGENT_PORT` (8081), mit Token |
| MQTT (nur `--mqtt`) | `WG_IP:1883`, mit Passwort |

## Backup

Verlauf, Alarme und Befehlsprotokoll liegen im Docker-Volume `app-data` (SQLite).
Daten älter als 90 Tage werden automatisch gelöscht.
