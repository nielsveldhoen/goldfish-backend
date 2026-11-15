#!/usr/bin/env bash
#
# Off-box backup: haalt dagelijks een pg_dump van productie naar fedora.
#
#   scripts/backup-pull.sh            # één dump ophalen + oude opruimen
#   scripts/backup-pull.sh --verify   # idem, en de nieuwste dump terugzetten
#                                     # in een wegwerpcontainer + rijen tellen
#
# Draait als systemd-user-timer van niels (ops/systemd/goldfish-backup.*).
#
# Waarom PULL en niet push: de server kent geen enkele sleutel tot fedora. Wie
# de server overneemt, kan de backups hier dus niet lezen, wissen of
# versleutelen — precies het scenario waartegen een off-box kopie moet helpen.
#
# De sleutel (~/.ssh/goldfish-backup) staat op de server met een forced
# command in /root/.ssh/authorized_keys:
#
#   restrict,command="runuser -u postgres -- pg_dump -Fc goldfish" ssh-ed25519 AAAA… goldfish-backup@fedora
#
# Wat de client ook vraagt: de server voert alleen die pg_dump uit (geen shell,
# geen pty, geen port-forwarding). Lekt de sleutel, dan kan iemand er dumps
# mee ophalen — hetzelfde als wie deze map kan lezen — en niets anders.
#
# Retentie: dagelijks 30 dagen; de eerste dump van elke maand 12 maanden.
set -euo pipefail

KEY="${GOLDFISH_BACKUP_KEY:-$HOME/.ssh/goldfish-backup}"
TARGET="${GOLDFISH_SSH_TARGET:-root@178.104.88.142}"
DEST="${GOLDFISH_BACKUP_DIR:-$HOME/goldfish-backups/auto}"
KEEP_DAILY_DAYS=30
KEEP_MONTHLY=12
MIN_BYTES=50000   # productie-dump is ~300 kB; veel kleiner = iets mis

VERIFY=0
[[ "${1:-}" == "--verify" ]] && VERIFY=1

log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*"; }
die() { log "FOUT: $*" >&2; exit 1; }

[[ -f "$KEY" ]] || die "sleutel ontbreekt: $KEY (zie DEPLOY.md, 'Off-box backup')"
umask 077
mkdir -p "$DEST/daily" "$DEST/monthly"
chmod 700 "$DEST" "$DEST/daily" "$DEST/monthly"

stamp="$(date -u +%Y%m%d-%H%M)"
tmp="$(mktemp "$DEST/.incoming-XXXXXX")"
trap 'rm -f "$tmp"' EXIT

# Geen remote command meegeven: de forced command bepaalt wat er draait.
# StrictHostKeyChecking=yes: de host key moet al in known_hosts staan (dat is
# hij, de deploy-sleutel gebruikt dezelfde server) — nooit blind accepteren.
ssh -i "$KEY" -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes \
    -o ConnectTimeout=20 "$TARGET" >"$tmp" \
  || die "ssh/pg_dump mislukt"

size="$(stat -c %s "$tmp")"
(( size >= MIN_BYTES )) || die "dump is maar $size bytes — niet bewaard"
[[ "$(head -c 5 "$tmp")" == "PGDMP" ]] || die "geen custom-format pg_dump — niet bewaard"
if command -v pg_restore >/dev/null; then
  pg_restore --list "$tmp" >/dev/null 2>&1 || die "pg_restore --list leest de dump niet — niet bewaard"
fi

file="$DEST/daily/goldfish-prod-$stamp.dump"
mv "$tmp" "$file"
trap - EXIT
log "dump opgehaald: $file ($size bytes)"

# Eerste dump van de maand ook naar monthly/ (hardlink: geen extra ruimte).
month="$(date -u +%Y%m)"
if ! compgen -G "$DEST/monthly/goldfish-prod-$month*.dump" >/dev/null; then
  ln "$file" "$DEST/monthly/" 2>/dev/null || cp -p "$file" "$DEST/monthly/"
  log "maandkopie: $DEST/monthly/$(basename "$file")"
fi

# Opruimen.
find "$DEST/daily" -name 'goldfish-prod-*.dump' -mtime +"$KEEP_DAILY_DAYS" -print -delete \
  | sed 's/^/verwijderd (dagelijks): /'
ls -1t "$DEST/monthly"/goldfish-prod-*.dump 2>/dev/null | tail -n +"$((KEEP_MONTHLY + 1))" \
  | while read -r old; do rm -f "$old"; log "verwijderd (maand): $old"; done

# Optioneel: echte terugzet-test in een wegwerpcontainer.
if (( VERIFY )); then
  command -v podman >/dev/null || die "--verify vereist podman"
  name="goldfish-backup-verify-$$"
  podman run -d --rm --name "$name" -e POSTGRES_PASSWORD=verify \
    docker.io/library/postgres:18-alpine >/dev/null
  trap 'podman rm -f "$name" >/dev/null 2>&1 || true' EXIT
  for _ in $(seq 1 30); do
    podman exec "$name" pg_isready -U postgres >/dev/null 2>&1 && break
    sleep 1
  done
  podman exec "$name" createdb -U postgres goldfish
  podman exec -i "$name" pg_restore -U postgres -d goldfish --no-owner --no-privileges \
    --exit-on-error --single-transaction <"$file"
  counts="$(podman exec "$name" psql -U postgres -d goldfish -tAc \
    "SELECT (SELECT count(*) FROM users)||' users, '||(SELECT count(*) FROM decks)||' decks, '||(SELECT count(*) FROM cards)||' cards'")"
  log "terugzet-test geslaagd: $counts"
fi
