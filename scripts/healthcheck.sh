#!/usr/bin/env bash
# Usage: ALTRON_URL=https://... [ALTRON_OWNER_TOKEN=...] scripts/healthcheck.sh
set -euo pipefail
: "${ALTRON_URL:?Set ALTRON_URL to your server address}"
url="${ALTRON_URL%/}"
curl -fsS --max-time 90 --retry 2 "$url/health"; echo
if [[ -n "${ALTRON_OWNER_TOKEN:-}" ]]; then
  # The header is passed on stdin so the token does not show in the process list
  printf 'X-Altron-Token: %s' "$ALTRON_OWNER_TOKEN" |
    curl -fsS --max-time 30 -H @- "$url/status"; echo
fi
