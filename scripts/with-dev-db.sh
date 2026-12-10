#!/usr/bin/env bash
# Draai een commando tegen dezelfde database als de backend van dev.sh.
#
#   ./scripts/with-dev-db.sh node scripts/escape_card_braces.js
#   ./scripts/with-dev-db.sh --test node scripts/…     # de testversie (:3001)
#
# src/.env wijst naar een lokale Postgres die dev.sh niet gebruikt; dev.sh
# bouwt de DATABASE_URL zelf op (standaard via de SSH-tunnel naar productie).
# Dit script leest die URL uit de environment van het draaiende backendproces,
# dus dev.sh moet draaien (en de tunnel open staan).
set -euo pipefail

PORT="${GOLDFISH_API_PORT:-3000}"
if [[ "${1:-}" == "--test" ]]; then PORT="${GOLDFISH_TEST_API_PORT:-3001}"; shift; fi
[[ $# -gt 0 ]] || { echo "gebruik: $0 [--test] <commando…>" >&2; exit 2; }

pid="$(ss -tlnp 2>/dev/null | grep ":$PORT[[:space:]]" | grep -oP 'pid=\K[0-9]+' | head -1 || true)"
[[ -n "$pid" ]] || { echo "Geen backend op :$PORT — start eerst ./scripts/dev.sh" >&2; exit 1; }
[[ -r "/proc/$pid/environ" ]] || { echo "Kan de environment van proces $pid niet lezen (ander account?)" >&2; exit 1; }

url="$(tr '\0' '\n' <"/proc/$pid/environ" | grep -m1 '^DATABASE_URL=' | cut -d= -f2-)"
[[ -n "$url" ]] || { echo "Backend op :$PORT heeft geen DATABASE_URL" >&2; exit 1; }

host="$(python3 -c 'import sys, urllib.parse; u = urllib.parse.urlsplit(sys.argv[1]); print(f"{u.hostname}:{u.port}")' "$url")"
echo "database van de backend op :$PORT → $host" >&2
DATABASE_URL="$url" exec "$@"
