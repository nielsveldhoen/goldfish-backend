#!/usr/bin/env bash
# Zet de Azure Speech-sleutel en -regio in backend/src/.env en controleert
# ze meteen bij Azure. De sleutel wordt niet getoond en komt niet in je
# shell-historie.
#
#   ./scripts/set-azure-speech.sh
set -euo pipefail

ENV_FILE="$(cd "$(dirname "$0")/.." && pwd)/src/.env"

read -rp "Azure Speech-regio (bijv. swedencentral): " REGION
REGION="$(echo "$REGION" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
if [[ ! "$REGION" =~ ^[a-z0-9]+$ ]]; then
  echo "Ongeldige regio: alleen letters en cijfers, zoals 'swedencentral'." >&2
  exit 1
fi

read -rsp "Azure Speech-sleutel (KEY 1, wordt niet getoond): " KEY
echo
KEY="$(echo "$KEY" | tr -d '[:space:]')"
if [[ ! "$KEY" =~ ^[A-Za-z0-9]{20,}$ ]]; then
  echo "Dat lijkt geen Azure-sleutel (verwacht een lange reeks letters/cijfers)." >&2
  exit 1
fi

echo "Controleren bij Azure…"
CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST \
  "https://${REGION}.api.cognitive.microsoft.com/sts/v1.0/issueToken" \
  -H "Ocp-Apim-Subscription-Key: ${KEY}" -H "Content-Length: 0" || true)"
case "$CODE" in
  200) echo "✓ Sleutel en regio werken." ;;
  401) echo "✗ Azure weigert de sleutel (401): klopt de sleutel, en hoort hij bij regio '${REGION}'?" >&2; exit 1 ;;
  000) echo "✗ Geen verbinding met ${REGION}.api.cognitive.microsoft.com: klopt de regio?" >&2; exit 1 ;;
  *)   echo "✗ Onverwacht antwoord van Azure: HTTP ${CODE}." >&2; exit 1 ;;
esac

# Oude regels weghalen en nieuwe erachter; het bestand zelf blijft hetzelfde
# (eigenaar en rechten blijven staan).
touch "$ENV_FILE"
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT
grep -vE '^(AZURE_SPEECH_KEY|AZURE_SPEECH_REGION)=' "$ENV_FILE" > "$TMP" || true
{
  cat "$TMP"
  echo "AZURE_SPEECH_KEY=${KEY}"
  echo "AZURE_SPEECH_REGION=${REGION}"
} > "$ENV_FILE"

echo "✓ Opgeslagen in ${ENV_FILE}"

# Ter informatie: welke stemmen heeft deze regio. Mag nooit het script
# laten falen (grep zonder treffer geeft exit 1).
count() { { grep -oE "$1" <<<"$VOICES" || true; } | wc -l; }
VOICES_CODE="$(curl -s -o "$TMP" -w '%{http_code}' \
  "https://${REGION}.tts.speech.microsoft.com/cognitiveservices/voices/list" \
  -H "Ocp-Apim-Subscription-Key: ${KEY}" || true)"
VOICES="$(cat "$TMP" 2>/dev/null || true)"
if [[ "$VOICES_CODE" == "200" ]]; then
  TOTAL="$(count '"ShortName" *: *"')"
  SERBIAN="$(count '"Locale" *: *"sr-RS"')"
  MULTI="$(count '"ShortName" *: *"[^"]*Multilingual[^"]*"')"
  echo "  Stemmen in ${REGION}: ${TOTAL} (Servisch: ${SERBIAN}, Multilingual: ${MULTI})"
else
  echo "  (Stemmenlijst niet opgehaald: HTTP ${VOICES_CODE}; de sleutel is wel opgeslagen.)"
fi
echo "  Herstart de backend (dev.sh) om ze te laden."
