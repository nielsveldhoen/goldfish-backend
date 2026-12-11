#!/usr/bin/env bash
#
# Foto's en geluid van kaarten (backend/media/, gemaakt door scripts/decks/)
# naar de server, waar de backend ze serveert op /media/<sha>.<ext>.
#
#   ./scripts/deploy-media.sh            # uploaden (alleen wat er nog niet staat)
#   ./scripts/deploy-media.sh --dry-run  # laten zien wat er zou gaan
#
# Nooit --delete: bestanden heten naar hun inhoud (sha256) en veranderen dus
# nooit; een oude kaart op een toestel dat nog niet gesynct heeft kan een
# ouder bestand nog nodig hebben. deploy.sh laat media/ op de server met rust.
#
# Volgorde bij nieuwe decks: eerst dit script, dan publish.mjs — anders
# zien volgers kaarten waarvan de foto nog 404 geeft.
set -euo pipefail

SSH_KEY="${GOLDFISH_SSH_KEY:-}"
if [[ -z "$SSH_KEY" ]]; then
  for candidate in "$HOME/.ssh/fedora-hetzner" "$HOME/.ssh/ssh-key-2026-05-31-goldfish.key"; do
    [[ -f "$candidate" ]] && { SSH_KEY="$candidate"; break; }
  done
  SSH_KEY="${SSH_KEY:-$HOME/.ssh/fedora-hetzner}"
fi
SSH_TARGET="${GOLDFISH_SSH_TARGET:-root@178.104.88.142}"
REMOTE_DIR="${GOLDFISH_REMOTE_DIR:-/home/goldfish/backend}/media"
APP_USER="${GOLDFISH_APP_USER:-goldfish}"
API_URL="${GOLDFISH_API_URL:-https://api.goldfishstudy.app}"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOCAL_DIR="$REPO_DIR/media"

DRY=""
[[ "${1:-}" == "--dry-run" ]] && DRY="--dry-run"

[[ -f "$SSH_KEY" ]] || { echo "SSH-sleutel niet gevonden: $SSH_KEY" >&2; exit 1; }
[[ -d "$LOCAL_DIR" ]] || { echo "Geen $LOCAL_DIR — eerst node scripts/decks/birds.mjs" >&2; exit 1; }
count=$(find "$LOCAL_DIR" -maxdepth 1 -regextype posix-extended -regex '.*/[0-9a-f]{64}\.(webp|jpg|m4a)' | wc -l)
echo "lokaal: $count bestanden, $(du -sh "$LOCAL_DIR" | cut -f1)"

ssh -i "$SSH_KEY" -o ConnectTimeout=10 "$SSH_TARGET" \
  "install -d -o $APP_USER -g $APP_USER -m 755 '$REMOTE_DIR'"
# Alleen <sha>.webp / <sha>.jpg / <sha>.m4a; bestaande bestanden worden overgeslagen
# (--ignore-existing: zelfde naam = zelfde inhoud).
rsync -az $DRY --ignore-existing --info=stats1 \
  --include '*.webp' --include '*.jpg' --include '*.m4a' --exclude '*' \
  --chmod=F644 --chown="$APP_USER:$APP_USER" \
  -e "ssh -i $SSH_KEY" "$LOCAL_DIR/" "$SSH_TARGET:$REMOTE_DIR/"

[[ -n "$DRY" ]] && { echo "dry run: niets gewijzigd"; exit 0; }
remote_count=$(ssh -i "$SSH_KEY" "$SSH_TARGET" "find '$REMOTE_DIR' -maxdepth 1 -type f | wc -l")
echo "server: $remote_count bestanden in $REMOTE_DIR"

# Controle via de API: één bestand moet opvraagbaar zijn. Lukt dat niet, dan
# draait er nog een backend zonder de /media-route (eerst deploy.sh).
sample=$(ls "$LOCAL_DIR" | grep -E '^[0-9a-f]{64}\.(webp|jpg|m4a)$' | head -1)
code=$(curl -s -o /dev/null -w '%{http_code}' "$API_URL/media/$sample" || true)
if [[ "$code" == "200" ]]; then
  echo "OK: $API_URL/media/$sample → 200"
else
  echo "LET OP: $API_URL/media/$sample → $code (backend al gedeployed met migratie 053 en de /media-route?)" >&2
  exit 1
fi
