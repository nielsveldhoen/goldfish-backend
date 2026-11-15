#!/usr/bin/env bash
#
# Bouwt een LEGE database op tot de huidige schemastand: 000_baseline.sql en
# daarna elke migratie die nog niet in schema_migrations staat — dezelfde
# selectie als scripts/deploy.sh (001/002 en *_down nooit).
#
#   DATABASE_URL=postgresql://… scripts/db-from-scratch.sh
#
# Voor CI (.github/workflows/test.yml) en een verse test-DB. Weigert een
# database die al tabellen heeft.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
: "${DATABASE_URL:?DATABASE_URL ontbreekt}"

psql_() { psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q "$@"; }

tables="$(psql_ -tAc "SELECT count(*) FROM pg_tables WHERE schemaname = 'public'")"
[[ "$tables" == "0" ]] || { echo "Database is niet leeg ($tables tabellen) — gestopt." >&2; exit 1; }

psql_ -f migrations/000_baseline.sql
applied="$(psql_ -tAc 'SELECT version FROM schema_migrations')"
for file in migrations/[0-9]*.sql; do
  version="$(basename "$file" .sql)"
  case "$version" in 000_*|001_*|002_*|*_down) continue ;; esac
  grep -qx -- "$version" <<<"$applied" && continue
  psql_ -f "$file"
done
echo "schema op stand: $(psql_ -tAc 'SELECT max(version) FROM schema_migrations')"
