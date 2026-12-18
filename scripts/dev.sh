#!/usr/bin/env bash
#
# Goldfish — de hele stapel lokaal draaien: database, backend en webapp.
#
#   ./scripts/dev.sh                  # PRODUCTIE-database via een SSH-tunnel (standaard)
#   ./scripts/dev.sh --db local       # lege lokale database (podman)
#   ./scripts/dev.sh --db copy        # KOPIE van de productie-DB in de lokale container
#   ./scripts/dev.sh --db copy --fresh  # … en die kopie eerst opnieuw ophalen
#   ./scripts/dev.sh --no-build       # bestaande build/web hergebruiken (scheelt ~30 s)
#   ./scripts/dev.sh --status         # wat draait er, en waar
#   ./scripts/dev.sh --stop           # alles afsluiten
#
#   ./scripts/dev.sh --test           # TESTVERSIE bouwen en (her)starten, op de PRODUCTIE-DB
#   ./scripts/dev.sh --test --db copy [--fresh]  # … op een kopie van productie
#   ./scripts/dev.sh --test --no-build / --status / --stop
#
# De testversie (--test) is een tweede, losse stapel náást de gewone, alleen voor
# Niels: https://goldfish-test.home.veldhoen.me (:8091) met een eigen backend
# (https://goldfish-test-api.home.veldhoen.me, :3001), standaard op de PRODUCTIE-DB
# via een eigen tunnel (:5435; met --db copy een KOPIE in container goldfish-test-db,
# :5434) en een eigen build
# (build/web-test). Starten, stoppen of herbouwen van de een raakt de ander niet.
#
# Wat het opzet:
#   1. database   — podman-container met migrations/000_baseline.sql, OF een
#                   SSH-tunnel naar de productie-DB op 127.0.0.1:5433, OF een
#                   pg_dump van productie teruggezet in diezelfde container
#                   (--db copy: echte data, maar niets raakt productie; een
#                   bestaande kopie wordt hergebruikt tot je --fresh meegeeft)
#   2. backend    — node src/index.js op 127.0.0.1:3000 (van buiten alleen via Caddy)
#   3. webapp     — flutter build web (--base-href /app/) + een statische server
#                   op :8090 met de app op /app/, net als productie. De
#                   landingspagina (../site) hoort niet bij de testomgeving:
#                   / en elk ander pad sturen door naar /app/. De site lokaal
#                   bekijken doe je met scripts/test-site-local.sh.
#   4. verificatie— /version, de webapp, en de URL's die je op je telefoon opent
#
# Bereikbaar maken voor andere devices gaat via Tailscale + Caddy
# (~/projects/thuis): https://goldfish.home.veldhoen.me → :8090 en
# https://goldfish-api.home.veldhoen.me → :3000, alleen binnen de tailnet.
#
# NB: dit deployt NIETS naar productie. Daarvoor zijn deploy.sh en deploy-web.sh.
set -euo pipefail

# ── CONFIG ────────────────────────────────────────────────────────────────────
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DB_CONTAINER="${GOLDFISH_DB_CONTAINER:-goldfish-db}"
DB_IMAGE="${GOLDFISH_DB_IMAGE:-docker.io/library/postgres:18-alpine}"
DB_PORT="${GOLDFISH_DB_PORT:-5432}"
DB_PASSWORD="${GOLDFISH_DB_PASSWORD:-goldfish-lokaal}"
TUNNEL_PORT="${GOLDFISH_TUNNEL_PORT:-5433}"
API_PORT="${GOLDFISH_API_PORT:-3000}"
WEB_PORT="${GOLDFISH_WEB_PORT:-8090}"
# Tailnet-adressen (Caddy op deze machine, zie ~/projects/thuis): webapp → :$WEB_PORT,
# API → :$API_PORT. Alleen bereikbaar binnen de tailnet.
TS_WEB_URL="${GOLDFISH_TS_WEB_URL:-https://goldfish.home.veldhoen.me}"
TS_API_URL="${GOLDFISH_TS_API_URL:-https://goldfish-api.home.veldhoen.me}"

# Server waar de productie-DB draait (alleen voor --db remote).
SSH_KEY="${GOLDFISH_SSH_KEY:-}"
if [[ -z "$SSH_KEY" ]]; then
  for c in "$HOME/.ssh/fedora-hetzner" "$HOME/.ssh/ssh-key-2026-05-31-goldfish.key"; do
    [[ -f "$c" ]] && { SSH_KEY="$c"; break; }
  done
  SSH_KEY="${SSH_KEY:-$HOME/.ssh/fedora-hetzner}"
fi
TUNNEL_KEY="$SSH_KEY"   # sleutel voor --db remote (tunnel + DATABASE_URL); --test kan een eigen hebben
SSH_TARGET="${GOLDFISH_SSH_TARGET:-root@178.104.88.142}"
REMOTE_ENV="${GOLDFISH_REMOTE_ENV:-/home/goldfish/backend/src/.env}"

FLUTTER_DIR="${GOLDFISH_FLUTTER_DIR:-}"
if [[ -z "$FLUTTER_DIR" ]]; then
  # Naast de backend-repo eerst: dat klopt ook voor een andere gebruiker (claude).
  for c in "$REPO_DIR/../frontend" "$HOME/projects/goldfish/frontend" /mnt/c/programming/goldfish/goldfish_v1; do
    [[ -d "$c" ]] && { FLUTTER_DIR="$(cd "$c" && pwd)"; break; }
  done
fi

RUN_DIR="${TMPDIR:-/tmp}/goldfish-dev"
BUILD_DIR="$FLUTTER_DIR/build/web"
# Extra argument achter `node src/index.js` waaraan we de backend van de
# testversie herkennen (de backend zelf negeert het). Leeg = de gewone.
BACKEND_TAG=""

# ── ARGUMENTEN ────────────────────────────────────────────────────────────────
DB_MODE=remote   # standaard de productie-DB; --db local of --db copy voor lokaal
DB_GIVEN=0
TEST_ENV=0
DO_BUILD=1
FRESH_COPY=0
ACTION=start
for arg in "$@"; do
  case "$arg" in
    --db) ;;                              # "--db remote" — de waarde volgt hieronder
    --db=local|local)   DB_MODE=local; DB_GIVEN=1 ;;
    --db=remote|remote) DB_MODE=remote; DB_GIVEN=1 ;;
    --db=copy|copy)     DB_MODE=copy; DB_GIVEN=1 ;;
    --fresh)     FRESH_COPY=1 ;;
    --no-build)  DO_BUILD=0 ;;
    --status)    ACTION=status ;;
    --stop)      ACTION=stop ;;
    --test)      TEST_ENV=1 ;;
    --help|-h)   sed -n '2,/^set -e/{/^#/p}' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Onbekende optie: $arg (zie --help)" >&2; exit 2 ;;
  esac
done

# De testversie: alles op eigen poorten, een eigen container en een eigen build,
# zodat hij naast de gewone stapel draait zonder die te raken.
if (( TEST_ENV )); then
  # Standaard op de productie-DB (Niels, 02-12-2026); --db copy/local kan nog.
  DB_CONTAINER="${GOLDFISH_TEST_DB_CONTAINER:-goldfish-test-db}"
  DB_PORT="${GOLDFISH_TEST_DB_PORT:-5434}"
  TUNNEL_PORT="${GOLDFISH_TEST_TUNNEL_PORT:-5435}"
  API_PORT="${GOLDFISH_TEST_API_PORT:-3001}"
  WEB_PORT="${GOLDFISH_TEST_WEB_PORT:-8091}"
  TS_WEB_URL="${GOLDFISH_TEST_TS_WEB_URL:-https://goldfish-test.home.veldhoen.me}"
  TS_API_URL="${GOLDFISH_TEST_TS_API_URL:-https://goldfish-test-api.home.veldhoen.me}"
  # Per gebruiker: Claude (Linux-gebruiker claude) deployt de testversie ook zelf,
  # en kan niet schrijven in een map die Niels aanmaakte.
  RUN_DIR="${TMPDIR:-/tmp}/goldfish-test-$(id -un)"
  # De testversie bouwt uit een eigen KOPIE van de frontend: `flutter build` doet
  # een pub get, en wie een andere Flutter/pub-cache heeft (Claude) zou anders
  # .dart_tool/ in Niels' werkmap naar zijn eigen cache laten wijzen.
  TEST_SRC="${GOLDFISH_TEST_SRC:-$HOME/.cache/goldfish-test/frontend}"
  BUILD_DIR="$TEST_SRC/build/web-test"
  # Zonder de gewone serversleutel (Claude): de sleutel die op de server alleen
  # pg_dump mag (forced command in authorized_keys, zie DEPLOY.md doel 2c).
  if [[ -z "${GOLDFISH_SSH_KEY:-}" && ! -f "$SSH_KEY" && -f "$HOME/.ssh/goldfish-test-dump" ]]; then
    SSH_KEY="$HOME/.ssh/goldfish-test-dump"
    # Voor de tunnel: een sleutel die op de server alleen naar 127.0.0.1:5432
    # mag forwarden en als commando alleen de DATABASE_URL-regel geeft.
    [[ -f "$HOME/.ssh/goldfish-test-tunnel" ]] && TUNNEL_KEY="$HOME/.ssh/goldfish-test-tunnel"
  fi
  BACKEND_TAG="--goldfish-test"
fi
mkdir -p "$RUN_DIR"

# Foutlogboek van deze backend (src/utils/errorLog.js; in de app: Instellingen →
# Debug → Foutlogboek, alleen niels). Buiten de repo, want deploy.sh rsynct met
# --delete. De testversie heeft een eigen logboek.
if (( TEST_ENV )); then
  export ERROR_LOG_FILE="${GOLDFISH_TEST_ERROR_LOG:-$HOME/.local/state/goldfish/errors-test.jsonl}"
else
  export ERROR_LOG_FILE="${GOLDFISH_ERROR_LOG:-$HOME/.local/state/goldfish/errors.jsonl}"
fi
mkdir -p "$(dirname "$ERROR_LOG_FILE")"

BOLD=$'\033[1m'; RED=$'\033[31m'; GREEN=$'\033[32m'; YELLOW=$'\033[33m'; OFF=$'\033[0m'
step() { printf '\n%s==> %s%s\n' "$BOLD" "$*" "$OFF"; }
info() { printf '    %s\n' "$*"; }
warn() { printf '%s !! %s%s\n' "$YELLOW" "$*" "$OFF"; }
die()  { printf '%s !! %s%s\n' "$RED" "$*" "$OFF" >&2; exit 1; }

# Off-box backup (scripts/backup-pull.sh, systemd-timer): waarschuw luid als de
# nieuwste dump ouder is dan 2 dagen — een backup die stil faalt merk je anders
# pas als je hem nodig hebt.
check_offbox_backup() {
  local dir="${GOLDFISH_BACKUP_DIR:-$HOME/goldfish-backups/auto}/daily" newest
  [[ -d "$dir" ]] || { warn "Geen off-box backup gevonden ($dir) — zie DEPLOY.md, 'Off-box backup'."; return; }
  newest="$(find "$dir" -name 'goldfish-prod-*.dump' -mtime -2 -print -quit 2>/dev/null)"
  [[ -n "$newest" ]] || warn "Nieuwste off-box backup is ouder dan 2 dagen! Kijk: journalctl --user -u goldfish-backup"
}
check_offbox_backup
ok()   { printf '%s ✓  %s%s\n' "$GREEN" "$*" "$OFF"; }

port_busy() { ss -tln 2>/dev/null | grep -q ":$1[[:space:]]"; }

# De backend start als `node <REPO_DIR>/src/index.js`, maar een handmatig gestarte
# instance heet vaak `node src/index.js`. Beide patronen dus, anders blijft er een
# oude instance op poort 3000 zitten (zie de poortcheck bij het starten).
# De patronen eindigen op `$`: de backend van de testversie heeft $BACKEND_TAG
# achter zijn commandline en mag door de gewone stapel niet geraakt worden (en
# andersom).
# De backend draait onder een bewaker (zie start_backend): die eerst stoppen,
# anders start hij de backend meteen opnieuw.
BACKEND_KEEPER_TAG="goldfish-backend-keeper"
(( TEST_ENV )) && BACKEND_KEEPER_TAG="goldfish-test-backend-keeper"

kill_backend() {
  local killed=0
  pkill -f "$BACKEND_KEEPER_TAG" 2>/dev/null && info "backendbewaker gestopt"
  if [[ -n "$BACKEND_TAG" ]]; then
    pkill -f "node $REPO_DIR/src/index\.js $BACKEND_TAG\$" 2>/dev/null && killed=1
  else
    pkill -f "node $REPO_DIR/src/index\.js\$" 2>/dev/null && killed=1
    pkill -f 'node src/index\.js$' 2>/dev/null && killed=1
  fi
  (( killed )) && info "oude backend gestopt" || info "geen oude backend gevonden"
}

# De productie-tunnel draait onder een bewaker die ssh herstart zodra de
# verbinding wegvalt. Een losse `ssh -f` bleef na een netwerkhik dicht; de
# backend kreeg dan ECONNREFUSED, elke write uit de app een 500, en de
# wachtrij op de telefoon liep vol zonder dat iemand het zag.
TUNNEL_PATTERN="L $TUNNEL_PORT:127.0.0.1:5432"
KEEPER_TAG="goldfish-tunnel-keeper"
(( TEST_ENV )) && KEEPER_TAG="goldfish-test-tunnel-keeper"   # eigen tunnel, eigen bewaker

close_tunnel() {
  # Eerst de bewaker, anders start hij de tunnel meteen opnieuw.
  pkill -f "$KEEPER_TAG" 2>/dev/null && info "tunnelbewaker gestopt" || true
  pkill -f "$TUNNEL_PATTERN" 2>/dev/null && info "SSH-tunnel gesloten" || true
}

open_tunnel() {
  close_tunnel
  for i in $(seq 1 10); do port_busy "$TUNNEL_PORT" || break; sleep 0.5; done
  # ServerAlive 5 s × 2: een hangende verbinding (haperende thuislijn, gezien
  # december 2026) is na ~10 s weg en meteen opnieuw open, in plaats van na
  # ~45 s. Zolang hij hangt krijgt de backend geen DB en kan niemand inloggen.
  # Argumenten via $1..$3, zodat de commandline van de bewaker zelf niet op
  # TUNNEL_PATTERN matcht (alleen de ssh eronder doet dat).
  ( nohup bash -c '
      while true; do
        echo "[$(date -Is)] tunnel openen"
        ssh -i "$1" -N -o BatchMode=yes -o ExitOnForwardFailure=yes \
          -o ConnectTimeout=15 -o ServerAliveInterval=5 -o ServerAliveCountMax=2 \
          -L "$2:127.0.0.1:5432" "$3"
        rc=$?
        echo "[$(date -Is)] tunnel weg (exit $rc) — over 2 s opnieuw"
        sleep 2
      done' "$KEEPER_TAG" "$TUNNEL_KEY" "$TUNNEL_PORT" "$SSH_TARGET" \
      >>"$RUN_DIR/tunnel.log" 2>&1 & ) >/dev/null 2>&1 </dev/null
  for i in $(seq 1 30); do port_busy "$TUNNEL_PORT" && break; sleep 0.5; done
  port_busy "$TUNNEL_PORT" || die "Kon de SSH-tunnel niet openen. Log: $RUN_DIR/tunnel.log"
  info "tunnel geopend: 127.0.0.1:$TUNNEL_PORT → $SSH_TARGET (met bewaker, log: $RUN_DIR/tunnel.log)"
}

# host:port van de database waar de draaiende backend mee verbonden is, gelezen
# uit de environment van het proces op API_PORT (zonder wachtwoord). Leeg als
# er geen backend draait of het proces niet van ons is.
backend_db() {
  local pid
  pid="$(ss -tlnp 2>/dev/null | grep ":$API_PORT[[:space:]]" | grep -oP 'pid=\K[0-9]+' | head -1)"
  [[ -n "$pid" && -r "/proc/$pid/environ" ]] || return 0
  tr '\0' '\n' <"/proc/$pid/environ" | grep -m1 '^DATABASE_URL=' | cut -d= -f2- \
    | python3 -c 'import sys, urllib.parse; u = urllib.parse.urlsplit(sys.stdin.read().strip()); print(f"{u.hostname}:{u.port}")' \
    2>/dev/null || true
}

# ── STOP / STATUS ─────────────────────────────────────────────────────────────
stop_all() {
  step "Afsluiten"
  kill_backend
  pkill -f "serve_web.py $WEB_PORT" 2>/dev/null \
    || pkill -f "http.server $WEB_PORT" 2>/dev/null \
    && info "webserver gestopt" || info "webserver draaide niet"
  close_tunnel   # elke stapel heeft zijn eigen tunnel (andere poort en bewaker)
  if podman container exists "$DB_CONTAINER" 2>/dev/null; then
    podman stop "$DB_CONTAINER" >/dev/null && info "database gestopt (data is weg: --rm)"
  fi
  ok "Klaar"
}

# Staat er een productie-kopie in de lokale container? Print dan het tijdstip
# van de dump (leeg = geen kopie / geen database).
local_copy_stamp() {
  podman exec "$DB_CONTAINER" psql -U postgres -d goldfish -tAc \
    "SELECT to_char(taken_at, 'YYYY-MM-DD HH24:MI') FROM _dev_copy_of_prod" 2>/dev/null || true
}

show_status() {
  if (( TEST_ENV )); then step "Status testversie"; else step "Status"; fi
  if podman container exists "$DB_CONTAINER" 2>/dev/null; then
    local stamp; stamp="$(local_copy_stamp)"
    if [[ -n "$stamp" ]]; then
      info "database:  container '$DB_CONTAINER' op :$DB_PORT — KOPIE van productie (stand $stamp)"
    else
      info "database:  container '$DB_CONTAINER' op :$DB_PORT — lokale baseline"
    fi
  else
    info "database:  container draait niet"
  fi
  local tunnel_open=0 keeper=""
  port_busy "$TUNNEL_PORT" && tunnel_open=1
  pgrep -f "$KEEPER_TAG" >/dev/null 2>&1 && keeper=" (met bewaker)"
  (( tunnel_open )) \
    && info "tunnel:    127.0.0.1:$TUNNEL_PORT → productie-DB$keeper" \
    || info "tunnel:    niet open$keeper"
  if curl -s --max-time 3 "http://127.0.0.1:$API_PORT/version" >/dev/null 2>&1; then
    local v; v="$(curl -s --max-time 3 "http://127.0.0.1:$API_PORT/version")"
    local bk=""
    pgrep -f "$BACKEND_KEEPER_TAG" >/dev/null 2>&1 && bk=" (met bewaker)"
    info "backend:   :$API_PORT$bk — $v"
    # Niet raden uit de tunnel: kijk waar de backend echt heen wijst.
    local db; db="$(backend_db)"
    if [[ "$db" == *":$TUNNEL_PORT" ]]; then
      info "           → PRODUCTIE-database via de tunnel ($db)"
      (( tunnel_open )) || warn "Tunnel is dicht: de backend kan zijn database niet bereiken.
    Writes uit de app krijgen een 500 en blijven in de wachtrij staan.
    Herstel: $SELF --no-build"
    elif [[ "$db" == *":$DB_PORT" ]]; then
      info "           → lokale container ($db; kopie of baseline, zie 'database:')"
    elif [[ -n "$db" ]]; then
      info "           → database $db"
    else
      info "           → database onbekend (backend-proces niet leesbaar)"
    fi
  else
    if pgrep -f "$BACKEND_KEEPER_TAG" >/dev/null 2>&1; then
      info "backend:   draait niet, bewaker start hem opnieuw (zie $RUN_DIR/backend.log)"
    else
      info "backend:   draait niet"
    fi
  fi
  curl -s -o /dev/null --max-time 3 "http://127.0.0.1:$WEB_PORT/" 2>/dev/null \
    && info "webapp:    :$WEB_PORT" || info "webapp:    draait niet"
  info "logs:      $RUN_DIR"
}

# Wat je achter "$0" zet om deze stapel aan te spreken (in de hints hieronder).
SELF="$0"; (( TEST_ENV )) && SELF="$0 --test"

case "$ACTION" in
  stop)   stop_all; exit 0 ;;
  status) show_status; exit 0 ;;
esac

# ── 1. DATABASE ───────────────────────────────────────────────────────────────
(( TEST_ENV )) && printf '\n%sTESTVERSIE%s — %s (API :%s, container %s)\n' \
  "$BOLD" "$OFF" "$TS_WEB_URL" "$API_PORT" "$DB_CONTAINER"
step "1/4  Database ($DB_MODE)"

ensure_local_container() {
  command -v podman >/dev/null || die "podman ontbreekt (of gebruik een systeem-PostgreSQL; zie DEV_SETUP.md)."
  if podman container exists "$DB_CONTAINER" 2>/dev/null; then
    info "container '$DB_CONTAINER' draait al"
  else
    # Alleen op 127.0.0.1: er kan een kopie van productie in staan.
    podman run --rm -d --name "$DB_CONTAINER" \
      -e POSTGRES_PASSWORD=postgres -p "127.0.0.1:$DB_PORT:5432" "$DB_IMAGE" >/dev/null
    podman exec "$DB_CONTAINER" bash -c \
      'for i in $(seq 1 60); do pg_isready -U postgres -q && exit 0; sleep 1; done; exit 1' \
      || die "Postgres in de container kwam niet op."
    info "container gestart op :$DB_PORT"
  fi
  if ! podman exec "$DB_CONTAINER" psql -U postgres -tAc \
        "SELECT 1 FROM pg_roles WHERE rolname='goldfish'" | grep -q 1; then
    podman exec "$DB_CONTAINER" psql -U postgres -q \
      -c "CREATE ROLE goldfish LOGIN PASSWORD '$DB_PASSWORD';"
    info "rol goldfish aangemaakt"
  fi
}

if [[ "$DB_MODE" == local ]]; then
  ensure_local_container
  if [[ -n "$(local_copy_stamp)" ]]; then
    die "De lokale container bevat een KOPIE van productie (stand $(local_copy_stamp)).
    Gebruik --db copy om daarmee verder te werken, of verwijder de container
    (podman rm -f $DB_CONTAINER) voor een lege baseline."
  fi
  # Database en baseline alleen aanmaken als ze er nog niet zijn.
  if ! podman exec "$DB_CONTAINER" psql -U postgres -tAc \
        "SELECT 1 FROM pg_database WHERE datname='goldfish'" | grep -q 1; then
    podman exec "$DB_CONTAINER" psql -U postgres -q \
      -c "CREATE DATABASE goldfish OWNER goldfish;"
    info "database aangemaakt"
  fi
  applied="$(podman exec "$DB_CONTAINER" psql -U postgres -d goldfish -tAc \
    "SELECT count(*) FROM schema_migrations" 2>/dev/null || echo 0)"
  if [[ "$applied" -eq 0 ]]; then
    podman exec -i -e PGPASSWORD="$DB_PASSWORD" "$DB_CONTAINER" \
      psql -U goldfish -h 127.0.0.1 -d goldfish -v ON_ERROR_STOP=1 -q \
      < "$REPO_DIR/migrations/000_baseline.sql" >/dev/null
    info "baseline geladen"
  else
    info "schema staat al ($applied migraties)"
  fi
  export DATABASE_URL="postgresql://goldfish:$DB_PASSWORD@localhost:$DB_PORT/goldfish"
  ok "Lokale database klaar (leeg: geen accounts, geen decks)"

elif [[ "$DB_MODE" == copy ]]; then
  ensure_local_container
  # Een eventuele tunnel (van deze stapel) dicht: alles moet aantoonbaar lokaal zijn.
  close_tunnel
  stamp="$(local_copy_stamp)"
  if [[ -n "$stamp" && "$FRESH_COPY" -eq 0 ]]; then
    info "bestaande kopie hergebruikt (stand $stamp); verse kopie: $SELF --db copy --fresh"
  else
    [[ -f "$SSH_KEY" ]] || die "SSH-sleutel niet gevonden: $SSH_KEY"
    DUMP="$RUN_DIR/prod-copy.dump"
    info "pg_dump van productie ophalen (alleen lezen) …"
    ssh -i "$SSH_KEY" -o ConnectTimeout=15 -o StrictHostKeyChecking=accept-new "$SSH_TARGET" \
      "sudo -u postgres pg_dump -Fc --no-owner --no-privileges goldfish" > "$DUMP" \
      || die "pg_dump op $SSH_TARGET mislukte."
    [[ -s "$DUMP" ]] || die "Lege dump ontvangen."
    taken_at="$(date -u +'%Y-%m-%d %H:%M:%SZ')"
    info "dump: $(du -h "$DUMP" | cut -f1) — stand $taken_at"
    # De backend mag niet meer aan de oude database hangen als we hem droppen.
    kill_backend
    podman exec "$DB_CONTAINER" psql -U postgres -q \
      -c "DROP DATABASE IF EXISTS goldfish WITH (FORCE);" \
      -c "CREATE DATABASE goldfish OWNER goldfish;"
    # Terugzetten als de app-rol zelf, zodat alle objecten van goldfish zijn
    # (pgcrypto is een trusted extension: de database-eigenaar mag 'm maken).
    podman exec -i -e PGPASSWORD="$DB_PASSWORD" "$DB_CONTAINER" \
      pg_restore -U goldfish -h 127.0.0.1 -d goldfish --no-owner --no-privileges \
      --exit-on-error --single-transaction < "$DUMP" \
      || die "pg_restore mislukte (dump: $DUMP)."
    podman exec -e PGPASSWORD="$DB_PASSWORD" "$DB_CONTAINER" \
      psql -U goldfish -h 127.0.0.1 -d goldfish -q \
      -c "CREATE TABLE _dev_copy_of_prod (taken_at timestamptz NOT NULL);" \
      -c "INSERT INTO _dev_copy_of_prod VALUES ('$taken_at');"
    rm -f "$DUMP"
    stamp="$(local_copy_stamp)"
    info "kopie teruggezet: $(podman exec "$DB_CONTAINER" psql -U postgres -d goldfish -tAc \
      "SELECT count(*) || ' users, ' || (SELECT count(*) FROM decks) || ' decks, ' || (SELECT count(*) FROM cards) || ' cards' FROM users")"
  fi
  export DATABASE_URL="postgresql://goldfish:$DB_PASSWORD@localhost:$DB_PORT/goldfish"
  ok "Kopie van de productie-database klaar (stand $stamp) — productie wordt niet geraakt"

else
  [[ -f "$TUNNEL_KEY" ]] || die "SSH-sleutel niet gevonden: $TUNNEL_KEY"
  warn "PRODUCTIE-database. Alles wat je in de app doet is een echte wijziging."
  # Altijd vers openen: een al openstaande tunnel kan een losse ssh zonder
  # bewaker zijn.
  open_tunnel
  # Wachtwoord uit de server-.env; komt nergens op schijf en wordt niet geprint.
  prod_line="$(ssh -i "$TUNNEL_KEY" -o ConnectTimeout=10 "$SSH_TARGET" \
    "grep -m1 '^DATABASE_URL=' $REMOTE_ENV")" || die "Kan $REMOTE_ENV niet lezen."
  DATABASE_URL="$(PRODLINE="$prod_line" TP="$TUNNEL_PORT" python3 - <<'PY'
import os, urllib.parse
line = os.environ["PRODLINE"].split("=", 1)[1].strip().strip('"').strip("'")
u = urllib.parse.urlsplit(line)
pw = urllib.parse.quote(u.password or "", safe="")
netloc = f"{u.username}:{pw}@127.0.0.1:{os.environ['TP']}"
print(urllib.parse.urlunsplit((u.scheme, netloc, u.path, u.query, u.fragment)))
PY
)"
  export DATABASE_URL
  export DISABLE_BACKGROUND_JOBS=1   # geen purge-jobs vanaf een laptop op productie
  ok "Verbonden met de productie-database (opruimjobs uitgeschakeld)"
  # Eigen foto's en geluid (migratie 054): een upload hoort bij een kaart in de
  # echte database, dus het bestand gaat meteen ook naar de server, naast de
  # vogelfoto's (src/utils/mediaPush.js). Niet bij de testversie: die sleutel
  # mag alleen pg_dump/tunnel.
  if (( ! TEST_ENV )) && [[ -f "$SSH_KEY" ]]; then
    export MEDIA_PUSH_KEY="$SSH_KEY"
    export MEDIA_PUSH_TARGET="$SSH_TARGET:/home/goldfish/backend/media/"
    info "uploads gaan ook naar $SSH_TARGET:/home/goldfish/backend/media/"
  fi
fi

# ── 2. BACKEND ────────────────────────────────────────────────────────────────
step "2/4  Backend"
[[ -f "$REPO_DIR/src/.env" ]] || die "src/.env ontbreekt — zie DEV_SETUP.md stap 5."
# Welke database gaan we gebruiken? Zonder wachtwoord, puur om te kunnen zien of
# je op de lokale of de productie-DB zit.
info "database: $(python3 - <<'PY'
import os, urllib.parse
u = urllib.parse.urlsplit(os.environ["DATABASE_URL"])
print(f"{u.hostname}:{u.port}{u.path}")
PY
)"

kill_backend
# Pas starten als de poort echt vrij is; anders crasht node op EADDRINUSE en
# antwoordt de OUDE instance nog — dan lijkt alles goed terwijl je op de
# verkeerde database zit. Die fout is hier één keer gemaakt.
for i in $(seq 1 10); do port_busy "$API_PORT" || break; sleep 1; done
if port_busy "$API_PORT"; then
  die "Poort $API_PORT is nog bezet door:
    $(ss -tlnp 2>/dev/null | grep ":$API_PORT[[:space:]]" | sed 's/.*users://')
    Sluit dat af ($SELF --stop) en probeer opnieuw."
fi
# De >/dev/null op de subshell is nodig: zonder dat houdt hij de stdout van het
# script open, en dan blijft `./dev.sh | tail` eeuwig wachten op EOF.
# TRUST_PROXY=1: de backend luistert alleen op 127.0.0.1, dus wie erbij kan
# is Caddy (de tailnet-adressen) of deze machine zelf. Dan klopt het IP uit
# X-Forwarded-For en telt de rate limiter per apparaat in plaats van alles
# als 127.0.0.1.
# APP_URL: de links in verificatie- en resetmails. Altijd het tailnet-adres van de API
# (via Caddy), ook als src/.env nog een oud adres heeft (zoals het opgeheven
# fedora.<tailnet>.ts.net:3000, waardoor accountactivatie stukging). dotenv
# overschrijft een al gezette variabele niet.
# PORT en (bij de testversie) CORS_ORIGINS expliciet: src/.env is van de gewone
# stapel (:3000, goldfish.home.veldhoen.me), en dotenv overschrijft niets.
if (( TEST_ENV )); then export CORS_ORIGINS="$TS_WEB_URL"; fi
# shellcheck disable=SC2086  # $BACKEND_TAG is leeg of één woord
#
# De backend draait onder een bewaker, net als pm2 op productie: crasht hij,
# dan start de bewaker hem na een paar seconden opnieuw (na een crash vlak na
# het starten wacht hij langer, zodat een backend die meteen weer omvalt niet
# in een kringetje draait). Elke onverwachte stop schrijft hij ook in het
# foutlogboek, met het staartje van backend.log: zo zie je ook een stop die
# node zelf niet meer kon loggen (geheugen op, kill -9).
# Argumenten via $1..$4 ($0 is de tag waaraan kill_backend de bewaker
# herkent), zodat de commandline van de bewaker niet matcht op de patronen
# van kill_backend (alleen de node eronder doet dat).
: >"$RUN_DIR/backend.log"
( cd "$REPO_DIR" && PORT="$API_PORT" HOST=127.0.0.1 TRUST_PROXY=1 APP_URL="$TS_API_URL" \
    nohup bash -c '
      log="$3/backend.log"
      while true; do
        echo "[$(date -Is)] backend starten" >>"$log"
        started=$(date +%s)
        # shellcheck disable=SC2086  # $2 is leeg of één woord
        node "$1" $2 >>"$log" 2>&1
        rc=$?
        up=$(( $(date +%s) - started ))
        wait_s=3; (( up < 10 )) && wait_s=30
        echo "[$(date -Is)] backend gestopt (exit $rc na ${up} s) — over ${wait_s} s opnieuw" >>"$log"
        python3 "$4" "$rc" "$up" "$wait_s" "$log" 2>/dev/null || true
        sleep "$wait_s"
      done' "$BACKEND_KEEPER_TAG" "$REPO_DIR/src/index.js" "$BACKEND_TAG" "$RUN_DIR" \
        "$REPO_DIR/scripts/log-backend-stop.py" & ) \
  >/dev/null 2>&1 </dev/null
for i in $(seq 1 15); do
  curl -s --max-time 2 "http://127.0.0.1:$API_PORT/version" >/dev/null 2>&1 && break
  sleep 1
done
version_json="$(curl -s --max-time 5 "http://127.0.0.1:$API_PORT/version" || true)"
[[ -n "$version_json" ]] || die "Backend antwoordt niet. Log: $RUN_DIR/backend.log"
ok "Backend op :$API_PORT — $version_json"

# ── 3. WEBAPP ─────────────────────────────────────────────────────────────────
step "3/4  Webapp"
[[ -n "$FLUTTER_DIR" && -d "$FLUTTER_DIR" ]] || die "Flutter-repo niet gevonden.
    Geef het pad mee: GOLDFISH_FLUTTER_DIR=/pad/naar/frontend $0"

# Flutter: uit PATH, anders de eigen SDK in ~/flutter (zo heeft Claude het).
FLUTTER_BIN="${GOLDFISH_FLUTTER:-$(command -v flutter || echo "$HOME/flutter/bin/flutter")}"
[[ -x "$FLUTTER_BIN" ]] || die "flutter niet gevonden (PATH of ~/flutter). Geef het pad mee: GOLDFISH_FLUTTER=…"

# Waar praat de webapp straks met de API? Antwoordt de backend via het tailnet-adres
# (Caddy draait), dan die https-URL (werkt op je telefoon), anders localhost.
# De testversie altijd via Caddy: de app is alleen voor Niels' devices, en Caddy
# laat de gebruiker claude niet door (403), dus testen vanaf hier zegt niets.
if (( TEST_ENV )); then
  API_BASE_URL="$TS_API_URL"
  WEB_URL="$TS_WEB_URL"
elif curl -s -o /dev/null --max-time 5 -f "$TS_API_URL/version"; then
  API_BASE_URL="$TS_API_URL"
  WEB_URL="$TS_WEB_URL"
else
  API_BASE_URL="http://localhost:$API_PORT"
  WEB_URL="http://localhost:$WEB_PORT"
  warn "$TS_API_URL/version antwoordt niet — de build wijst naar localhost"
  warn "en werkt dus alleen op deze machine. Draait Caddy? systemctl status caddy"
fi
info "API_BASE_URL in de build: $API_BASE_URL"

if (( DO_BUILD && TEST_ENV )); then
  # De werkmap zoals hij nu is, zonder builds, caches en de native platforms.
  mkdir -p "$TEST_SRC"
  rsync -a --delete \
    --exclude=/build/ --exclude=/.dart_tool/ --exclude=/.git/ \
    --exclude=/android/ --exclude=/android-dist/ --exclude=/ios/ \
    --exclude=/linux/ --exclude=/macos/ --exclude=/windows/ \
    "$FLUTTER_DIR/" "$TEST_SRC/"
  info "frontend gekopieerd naar $TEST_SRC"
fi

if (( DO_BUILD )); then
  # --pwa-strategy=none: geen service worker. Die cachet index.html, en dan
  # krijg je op je telefoon of tablet een oude versie te zien terwijl je denkt
  # dat je de nieuwe test — vooral vervelend bij wijzigingen in index.html zelf,
  # want daar zit de service worker precies voor. Voor een testrun wil je altijd
  # zien wat er nu gebouwd is; deploy-web.sh laat de service worker staan.
  #
  # --base-href /app/: net als productie staat de app onder /app/ en de site op /.
  # --output: de testversie bouwt naar build/web-test, zodat hij de build die
  # :8090 serveert niet overschrijft.
  # SRS v5 staat standaard aan (srs_v5_scale.dart); terug naar v4 kan met
  # --dart-define=SRS_V5=false.
  info "flutter build web … (log: $RUN_DIR/build.log)"
  ( cd "$( (( TEST_ENV )) && echo "$TEST_SRC" || echo "$FLUTTER_DIR")" \
      && "$FLUTTER_BIN" build web --release --pwa-strategy=none \
      --base-href /app/ --dart-define=API_BASE_URL="$API_BASE_URL" \
      --output "$BUILD_DIR" ) >"$RUN_DIR/build.log" 2>&1 \
    || die "flutter build web faalde. Log: $RUN_DIR/build.log"
  info "gebouwd"
else
  [[ -f "$BUILD_DIR/main.dart.js" ]] \
    || die "Geen bestaande build in $BUILD_DIR — laat --no-build weg."
  grep -q '<base href="/app/">' "$BUILD_DIR/index.html" \
    || die "De bestaande build staat niet op /app/ (oude indeling) — laat --no-build weg."
  warn "Build hergebruikt; als die met een andere API_BASE_URL is gemaakt, klopt hij niet."
fi

# serve_web.py in plaats van `python3 -m http.server`: die laatste stuurt geen
# Cache-Control, en dan hergebruikt je browser main.dart.js uit zijn cache
# terwijl je denkt de nieuwe build te bekijken.
pkill -f "serve_web.py $WEB_PORT" 2>/dev/null || true
pkill -f "http.server $WEB_PORT" 2>/dev/null || true
# --geen-site: de landingspagina hoort niet bij de testomgeving; alles buiten
# /app/ stuurt door naar de app.
( nohup python3 "$REPO_DIR/scripts/serve_web.py" "$WEB_PORT" "$BUILD_DIR" --geen-site \
    >"$RUN_DIR/web.log" 2>&1 & ) >/dev/null 2>&1 </dev/null
sleep 1
# Antwoordt er iets op de poort terwijl onze server al dood is, dan zit er een
# ander proces op (een vergeten preview): dan zou je dat bekijken, niet dit.
pgrep -f "serve_web.py $WEB_PORT" >/dev/null \
  || die "serve_web.py startte niet — bezet :$WEB_PORT? Zie $RUN_DIR/web.log en: ss -ltnp | grep $WEB_PORT"
curl -s -o /dev/null --max-time 5 "http://127.0.0.1:$WEB_PORT/" || die "Webserver antwoordt niet."
curl -s --max-time 5 "http://127.0.0.1:$WEB_PORT/app/" | grep '<base href="/app/">' >/dev/null \
  || die "De app antwoordt niet op /app/."
[[ "$(curl -s -o /dev/null -w '%{redirect_url}' --max-time 5 "http://127.0.0.1:$WEB_PORT/")" == */app/ ]] \
  || die "/ stuurt niet door naar /app/ — draait er een oude serve_web.py?"
ok "App op :$WEB_PORT/app/ (/ stuurt door naar de app; geen landingspagina)"

# ── 4. VERIFICATIE ────────────────────────────────────────────────────────────
step "4/4  Verificatie"
# De testversie direct bij de backend (Caddy laat claude niet door); de CORS-
# beslissing neemt de backend zelf, dus dat test hetzelfde.
CHECK_API="$API_BASE_URL"; (( TEST_ENV )) && CHECK_API="http://127.0.0.1:$API_PORT"
code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 \
  -X OPTIONS "$CHECK_API/v2/auth/login" \
  -H "Origin: $WEB_URL" -H 'Access-Control-Request-Method: POST' || echo 000)"
if [[ "$code" == "204" ]]; then
  ok "CORS: $WEB_URL mag bij de API"
else
  warn "CORS-preflight gaf $code. Staat $WEB_URL in CORS_ORIGINS in src/.env?"
fi

printf '\n%sOpenen:%s  %s/app/\n' "$BOLD" "$OFF" "$WEB_URL"
if [[ "$DB_MODE" == remote ]]; then
  printf '%sLet op:%s je werkt in de PRODUCTIE-database — echte accounts, echte data.\n' "$RED" "$OFF"
elif [[ "$DB_MODE" == copy ]]; then
  printf 'KOPIE van productie (stand %s): je eigen account en decks, wachtwoord\n' "$(local_copy_stamp)"
  printf 'als op productie. Niets hiervan raakt de echte database. Verse kopie: %s --fresh\n' "$SELF --db copy"
else
  printf 'Lokale database: leeg. Registreren kan, maar inloggen vraagt een geverifieerd\n'
  printf 'account — zonder RESEND_API_KEY doe je dat met de hand:\n'
  printf "  podman exec %s psql -U postgres -d goldfish \\\\\n" "$DB_CONTAINER"
  printf "    -c \"UPDATE users SET email_verified = true WHERE email = 'jouw@adres';\"\n"
fi
printf 'Stoppen: %s --stop   ·   Status: %s --status   ·   Logs: %s\n' "$SELF" "$SELF" "$RUN_DIR"
