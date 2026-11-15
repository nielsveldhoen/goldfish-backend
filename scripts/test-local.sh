#!/usr/bin/env bash
#
# Draait `npm test` tegen een WEGWERP-PostgreSQL in podman — nooit tegen de
# database uit src/.env (dat kan de productie-tunnel of een systeem-PG zijn).
#
#   scripts/test-local.sh            # alle tests
#   scripts/test-local.sh --audit    # idem + npm audit --omit=dev
#
# De container (postgres:18-alpine, willekeurige poort op 127.0.0.1) wordt
# opgebouwd met scripts/db-from-scratch.sh en na afloop altijd verwijderd.
# Gebruikt door scripts/deploy.sh (stap 2).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

command -v podman >/dev/null || { echo "test-local: podman ontbreekt" >&2; exit 1; }

name="goldfish-test-$$"
pw="test-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
podman run -d --rm --name "$name" -p 127.0.0.1::5432 \
  -e POSTGRES_USER=goldfish -e POSTGRES_PASSWORD="$pw" -e POSTGRES_DB=goldfish \
  docker.io/library/postgres:18-alpine >/dev/null
trap 'podman rm -f "$name" >/dev/null 2>&1 || true' EXIT

# pg_isready is al "ja" tijdens de init-fase van het image; wacht op een echte query.
for _ in $(seq 1 60); do
  podman exec "$name" psql -U goldfish -d goldfish -h 127.0.0.1 -tAc 'SELECT 1' >/dev/null 2>&1 && break
  sleep 1
done
port="$(podman port "$name" 5432/tcp | head -1 | sed 's/.*://')"

PSQL_CONTAINER="$name" scripts/db-from-scratch.sh

# Expliciet gezet = dotenv overschrijft ze niet (src/.env levert alleen de rest).
export DATABASE_URL="postgresql://goldfish:$pw@127.0.0.1:$port/goldfish"
export AI_PROVIDER=fake
npm test
if [[ "${1:-}" == "--audit" ]]; then
  npm audit --omit=dev
fi
