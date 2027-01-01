#!/usr/bin/env bash
# The central build gate: boundaries → lint → migrations drift → types → core suite (full + core+tasks, core+messenger
# profiles: the core suite and the module's own tests) → contract → the same with an expired Pro license → perf (serial) → e2e.
# Perf specs (p95/p50 timing assertions, e.g. packages/core/kernel/test/search.test.ts, discussion.test.ts, ai-v1.test.ts; fields.test.ts —
# the field-class job over 10 000 entities ≤ 60 s, K6; client/test/store-incremental.test.ts — one command's optimistic path
# over 10 000 tasks is O(changed)) are `describe.skipIf`-gated on
# KOLES_PERF and skipped in the parallel runs above — timing under file-parallel load is noise, not signal. They run
# here, serially (--no-file-parallelism), with KOLES_PERF=1. So does the one timing e2e spec, tests/e2e/perf-optimistic.spec.ts
# (skipped without KOLES_PERF, so not in the loaded e2e run below): a task created optimistically in Chrome with 10 000
# tasks in the store shows in ≤ 50 ms p95 (ADR 0004 #5, S0 — ADR 0016). A failed perf stage is run once more (printed as
# `perf retry 1/1`): a foreign load spike on the machine can push one run past a threshold; a second failure fails the
# gate. Thresholds and sampling are not relaxed by this.
set -euo pipefail
cd "$(dirname "$0")/.."
bash scripts/db.sh start >/dev/null
echo "== boundaries";  pnpm -s lint:boundaries
echo "== lint";        pnpm -s lint
echo "== migrations";  pnpm -s migrations check
echo "== types";       for d in packages/cli packages/core/kernel packages/core/client packages/modules/tasks packages/modules/messenger packages/modules/docs apps/server apps/web scripts tests; do npx tsc -p "$d"; done; echo "types ok"
echo "== core + all modules + contract"; npx vitest run 2>&1 | grep -E "Test Files|Tests |FAIL|✗|×" 
echo "== profile core+tasks"; KOLES_MODULES=tasks npx vitest run packages/core/kernel/test packages/modules/tasks/test 2>&1 | grep -E "Test Files|Tests |FAIL|×"
echo "== profile core+messenger"; KOLES_MODULES=messenger npx vitest run packages/core/kernel/test packages/modules/messenger/test 2>&1 | grep -E "Test Files|Tests |FAIL|×"
# the same suites on a server whose Pro license is over: Community must not notice (ADR 0025)
echo "== core + all modules + contract, expired license"; KOLES_TEST_LICENSE=readonly npx vitest run packages tests/contract 2>&1 | grep -E "Test Files|Tests |FAIL|×"
perf() {
  KOLES_PERF=1 npx vitest run --no-file-parallelism --silent=false packages/core/kernel/test/search.test.ts packages/core/kernel/test/discussion.test.ts packages/core/kernel/test/ai-v1.test.ts packages/core/kernel/test/fields.test.ts packages/core/client/test/store-incremental.test.ts 2>&1 | grep -E "Test Files|Tests |FAIL|×|\[search|\[ai-v1|\[fields|\[store-optimistic" &&
    KOLES_PERF=1 npx playwright test --project=chrome tests/e2e/perf-optimistic.spec.ts 2>&1 | grep -E "passed|failed|✘|\[optimistic"
}
echo "== perf (serial)"; perf || { echo "perf retry 1/1"; perf; }
echo "== e2e (Chrome)"; npx playwright test --project=chrome 2>&1 | grep -E "passed|failed|flaky|✘"
