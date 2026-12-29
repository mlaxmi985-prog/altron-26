#!/usr/bin/env bash
# Apply the database schema (optional), trigger a Render deploy, then check health.
#   DATABASE_URL        PostgreSQL / Supabase connection string (optional)
#   RENDER_DEPLOY_HOOK  Render > Settings > Deploy Hook
#   ALTRON_URL          checked after deploying (optional)
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ -n "${DATABASE_URL:-}" ]]; then
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q -f schema.sql
  echo "Schema applied"
fi
: "${RENDER_DEPLOY_HOOK:?Set RENDER_DEPLOY_HOOK}"
curl -fsS -X POST "$RENDER_DEPLOY_HOOK" >/dev/null
echo "Deploy triggered"
if [[ -n "${ALTRON_URL:-}" ]]; then
  sleep 60  # the old version stays up while Render builds
  scripts/healthcheck.sh
fi
