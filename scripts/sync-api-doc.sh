#!/usr/bin/env bash
# Kopieert backend/BACKEND_API.md (de bron) naar de frontend-repo. Eén bron,
# want twee losse kopieën liepen uiteen. Commit daarna in de frontend.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dest="${GOLDFISH_FLUTTER_DIR:-$here/../frontend}/BACKEND_API.md"
cp "$here/BACKEND_API.md" "$dest"
echo "bijgewerkt: $dest"
