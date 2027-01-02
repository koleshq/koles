#!/usr/bin/env bash
# Fresh database + server for Playwright (fake AI for determinism: the Anthropic key is blanked). Sign-in is real: the dev mailbox
# (KOLES_DEV=1, GET /v1/dev/mail?to=) hands the e2e helper its code; links in letters point at the e2e web port.
set -euo pipefail
cd "$(dirname "$0")/.."
bash scripts/db.sh start >/dev/null
STACK="${KOLES_E2E_STACK:-0}" # several runs at once: see playwright.config.ts
DB="koles_e2e$([[ "$STACK" == 0 ]] || echo "_$STACK")"
PSQL="$(bash scripts/db.sh bin)/psql"
"$PSQL" -h localhost -p "${KOLES_PG_PORT:-54329}" -U postgres -q -c "drop database if exists $DB with (force)" -c "create database $DB" postgres
exec env KOLES_DB_NAME="$DB" KOLES_DEV=1 KOLES_SEED=1 KOLES_MODULES="${KOLES_E2E_MODULES:-tasks,messenger}" KOLES_AI_FAKE=1 KOLES_ANTHROPIC_API_KEY= KOLES_PUBLIC_URL=http://localhost:$((5220 + STACK)) PORT=$((4020 + STACK)) pnpm --filter @koles/server start
