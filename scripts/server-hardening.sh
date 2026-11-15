#!/usr/bin/env bash
#
# Eenmalige serverhardening (SECURITY_PLAN.md fase 5). Draai vanaf fedora als
# niels; logt in als root met de deploy-sleutel. Idempotent: nogmaals draaien
# kan geen kwaad.
#
#   ./scripts/server-hardening.sh
#
# Wat het doet (alles met een backup vooraf en een syntaxcheck vóór reload):
#   1. nginx: server_tokens off + limit_conn per IP op de API
#   2. off-box backup: sleutel ~/.ssh/goldfish-backup aanmaken (als hij er nog
#      niet is) en op de server zetten met een forced command (alleen pg_dump)
#   3. SSH: oude RSA-sleutel(s) uit /root/.ssh/authorized_keys, root alleen
#      met sleutel, geen wachtwoorden
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
KEY="${GOLDFISH_SSH_KEY:-$HOME/.ssh/fedora-hetzner}"
TARGET="${GOLDFISH_SSH_TARGET:-root@178.104.88.142}"
BACKUP_KEY="$HOME/.ssh/goldfish-backup"
API_SITE="${GOLDFISH_API_SITE:-/etc/nginx/sites-available/api-goldfishstudy}"
STAMP="$(date +%Y%m%d-%H%M)"

BOLD=$'\033[1m'; RED=$'\033[31m'; GREEN=$'\033[32m'; OFF=$'\033[0m'
step() { printf '\n%s==> %s%s\n' "$BOLD" "$*" "$OFF"; }
ok()   { printf '%s ✓  %s%s\n' "$GREEN" "$*" "$OFF"; }
die()  { printf '%s !! %s%s\n' "$RED" "$*" "$OFF" >&2; exit 1; }
remote() { ssh -i "$KEY" -o ConnectTimeout=10 "$TARGET" "$@"; }

[[ -f "$KEY" ]] || die "Deploy-sleutel niet gevonden: $KEY"
remote true || die "Kan niet inloggen op $TARGET"

# ── 1. NGINX ─────────────────────────────────────────────────────────────────
step "1/3  nginx: server_tokens off + verbindingslimiet op de API"
remote "cp -a /etc/nginx /root/nginx.bak-$STAMP"
scp -q -i "$KEY" "$REPO_DIR/nginx/goldfish-limits.conf" "$TARGET:/etc/nginx/conf.d/goldfish-limits.conf"
scp -q -i "$KEY" "$REPO_DIR/nginx/goldfish-api-limits.conf" "$TARGET:/etc/nginx/snippets/goldfish-api-limits.conf"
# Include na elke server_name-regel van het API-blok (HTTP-redirect én HTTPS);
# alleen als hij er nog niet staat.
remote "grep -qE '^[[:space:]]*server_tokens' /etc/nginx/nginx.conf \
  || sed -i 's/^\([[:space:]]*\)# *server_tokens off;/\1server_tokens off;/' /etc/nginx/nginx.conf"
remote "grep -qE '^[[:space:]]*server_tokens' /etc/nginx/nginx.conf \
  || sed -i '/^http {/a\    server_tokens off;' /etc/nginx/nginx.conf"
remote "grep -q goldfish-api-limits.conf $API_SITE || \
  sed -i '/server_name api\.goldfishstudy\.app;/a\    include /etc/nginx/snippets/goldfish-api-limits.conf;' $API_SITE"
remote "grep -q goldfish-api-limits.conf $API_SITE" \
  || printf '%s !! include niet geplaatst: geen regel "server_name api.goldfishstudy.app;" in %s.\n    Zet "include /etc/nginx/snippets/goldfish-api-limits.conf;" met de hand in het API-serverblok.%s\n' "$RED" "$API_SITE" "$OFF"
if remote "nginx -t" 2>&1 | tail -2; then
  remote "systemctl reload nginx"
  ok "nginx herladen (backup: /root/nginx.bak-$STAMP)"
else
  remote "rm -rf /etc/nginx && cp -a /root/nginx.bak-$STAMP /etc/nginx && nginx -t"
  die "nginx -t faalde — /etc/nginx teruggezet uit /root/nginx.bak-$STAMP, niet herladen."
fi
curl -sI https://api.goldfishstudy.app/version | tr -d '\r' | grep -qi '^server: nginx$' \
  && ok "Server-header zonder versie" || printf '    (controleer de Server-header met curl -sI)\n'

# ── 2. BACKUP-SLEUTEL ────────────────────────────────────────────────────────
step "2/3  Off-box backup: sleutel met forced command"
if [[ ! -f "$BACKUP_KEY" ]]; then
  ssh-keygen -q -t ed25519 -N "" -C "goldfish-backup@fedora" -f "$BACKUP_KEY"
  ok "sleutel aangemaakt: $BACKUP_KEY"
fi
pub="$(cat "$BACKUP_KEY.pub")"
entry="restrict,command=\"runuser -u postgres -- pg_dump -Fc goldfish\" $pub"
remote "cp -a /root/.ssh/authorized_keys /root/.ssh/authorized_keys.bak-$STAMP; \
  grep -qF '$(awk '{print $2}' "$BACKUP_KEY.pub")' /root/.ssh/authorized_keys \
  || printf '%s\n' '$entry' >> /root/.ssh/authorized_keys"
# Proef: de sleutel mag alleen een dump opleveren.
head5="$(ssh -i "$BACKUP_KEY" -o BatchMode=yes -o IdentitiesOnly=yes "$TARGET" 'echo dit-mag-niet' | head -c 5)"
[[ "$head5" == "PGDMP" ]] && ok "backup-sleutel levert een dump (en niets anders)" \
  || die "backup-sleutel gaf geen dump terug — kijk /root/.ssh/authorized_keys na"

# ── 3. SSH ───────────────────────────────────────────────────────────────────
step "3/3  SSH: oude RSA-sleutels weg, root alleen met sleutel"
remote "echo 'Sleutels vóór opschonen:'; ssh-keygen -lf /root/.ssh/authorized_keys"
# De fedora-sleutel (ed25519) en de backup-sleutel blijven; RSA-sleutels (de
# oude laptop, RSA-2048 uit mei 2026) gaan eruit. Backup staat ernaast.
remote "grep -v '^ssh-rsa ' /root/.ssh/authorized_keys > /root/.ssh/authorized_keys.new \
  && grep -q '^ssh-ed25519 ' /root/.ssh/authorized_keys.new \
  && mv /root/.ssh/authorized_keys.new /root/.ssh/authorized_keys \
  && chmod 600 /root/.ssh/authorized_keys"
remote true || die "Inloggen werkt niet meer?! Herstel via de Hetzner-console: /root/.ssh/authorized_keys.bak-$STAMP"
ok "RSA-sleutels verwijderd; inloggen met $KEY werkt nog (backup: authorized_keys.bak-$STAMP)"

remote "printf '%s\n' '# Goldfish (scripts/server-hardening.sh)' \
  'PermitRootLogin prohibit-password' 'PasswordAuthentication no' \
  'KbdInteractiveAuthentication no' 'X11Forwarding no' > /etc/ssh/sshd_config.d/10-goldfish.conf \
  && sshd -t && (systemctl reload ssh 2>/dev/null || true)"
remote true && ok "sshd: root alleen met sleutel, geen wachtwoorden"

printf '\n%s✓ Klaar.%s Volgende stap: de backup-timer op fedora (DEPLOY.md, "Off-box backup").\n' "$GREEN" "$OFF"
