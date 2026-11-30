#!/usr/bin/env bash
# Einmalige Einrichtung auf dem Server: .env anlegen und Geheimnisse erzeugen.
#   ./setup.sh          -> TRANSPORT=http (Standard)
#   ./setup.sh --mqtt   -> zusätzlich MQTT-Broker mit Zugängen
set -euo pipefail
cd "$(dirname "$0")"

[ -f .env ] || cp .env.example .env
chmod 600 .env

rand() { openssl rand -base64 64 | tr -d '/+=\n' | cut -c1-"$1"; }
setvar() { # setvar NAME WERT – nur setzen, wenn noch leer
  if grep -qE "^$1=$" .env; then sed -i "s|^$1=$|$1=$2|" .env; fi
}
getvar() { grep -E "^$1=" .env | tail -1 | cut -d= -f2-; }

setvar SECRET_KEY "$(rand 64)"
setvar AGENT_TOKEN "$(rand 48)"

if [ "${1:-}" = "--mqtt" ]; then
  sed -i 's/^TRANSPORT=.*/TRANSPORT=mqtt/; s/^COMPOSE_PROFILES=.*/COMPOSE_PROFILES=mqtt/' .env
fi

echo
if [ "$(getvar TRANSPORT)" = "mqtt" ]; then
  setvar MQTT_PASSWORD "$(rand 32)"
  WEBAPP_PW=$(getvar MQTT_PASSWORD)
  if [ ! -s mosquitto/passwd ]; then
    WERKSTATT_PW=$(rand 32)
    docker run --rm -v "$PWD/mosquitto:/m" eclipse-mosquitto:2 sh -c "
      rm -f /m/passwd && touch /m/passwd && chown 1883:1883 /m/passwd && chmod 0700 /m/passwd &&
      mosquitto_passwd -b /m/passwd webapp '$WEBAPP_PW' &&
      mosquitto_passwd -b /m/passwd werkstatt '$WERKSTATT_PW'" 2>&1 | grep -vE '^(Adding password|Warning: File|To fix this)' || true
    echo "Für die .env des Werkstatt-PCs (TRANSPORT=mqtt):"
    echo "  MQTT_USER=werkstatt"
    echo "  MQTT_PASSWORD=$WERKSTATT_PW"
    echo "(Wird nur jetzt angezeigt – bitte notieren.)"
  fi
else
  echo "Für die .env des Werkstatt-PCs (TRANSPORT=http):"
  echo "  AGENT_TOKEN=$(getvar AGENT_TOKEN)"
  echo "  SERVER_URL=http://<AGENT_LISTEN>:$(getvar AGENT_PORT)   bzw. https://<deine-domain>"
  echo "(Der Token steht auch in dieser .env.)"
fi

echo
if ! grep -qE '^USERS=.+' .env; then
  echo "Noch zu tun: Login für die WebApp anlegen und die ausgegebene USERS=...-Zeile in .env eintragen:"
  echo "  docker compose build app && docker compose run --rm --no-deps app python -m app.hashpw <name>"
fi
echo "Dann .env prüfen (AGENT_LISTEN, PUBLIC_URL) und starten: docker compose up -d --build"
