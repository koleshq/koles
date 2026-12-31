#!/usr/bin/env bash
# The public demo for Playwright (playwright.demo.config.ts): the built app and a server with KOLES_DEMO=1 on a new database.
# It resets at midnight UTC only, and starts after it when it is near: a reset in the middle of a run sends the tests to the door.
set -euo pipefail
cd "$(dirname "$0")/.."
bash scripts/db.sh start >/dev/null
DB=koles_e2e_demo
"$(bash scripts/db.sh bin)/psql" -h localhost -p "${KOLES_PG_PORT:-54329}" -U postgres -q -c "drop database if exists $DB with (force)" -c "create database $DB" postgres
[ -n "${KOLES_E2E_BUILT:-}" ] || pnpm --filter @koles/web build >/dev/null
while [ "$(date -u +%H%M)" -ge 2355 ]; do sleep 5; done
exec env KOLES_DEMO=1 KOLES_DEMO_RESET_HOURS=24 KOLES_DB_NAME="$DB" KOLES_SERVE_WEB=1 KOLES_FILES_DIR=.local/e2e-demo-files KOLES_AUTH_SECRET=e2e-demo-secret-of-forty-characters-0000 KOLES_PUBLIC_URL=http://localhost:4018 KOLES_HOST=127.0.0.1 PORT=4018 node apps/server/src/main.ts
