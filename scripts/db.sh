#!/usr/bin/env bash
# Local Postgres for dev and tests — a private cluster inside the repo (.local/pg), nothing system-wide.
#   pnpm db start | stop | status | reset | psql [db]
# Postgres 17 (ADR 0016 §7): PG_BIN if set, else Homebrew's or the Debian / Ubuntu package (/usr/lib/postgresql/17/bin). Port: KOLES_PG_PORT (default 54329).
# A cluster of another major version in .local/pg (the spike ran 14) is stopped and recreated — it holds no prod data.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DATA="$ROOT/.local/pg"
PORT="${KOLES_PG_PORT:-54329}"
PG_MAJOR=17
bin_of() {
  local deb="/usr/lib/postgresql/$1/bin"
  if [[ -x "$deb/pg_ctl" ]]; then echo "$deb"; return; fi
  echo "$(brew --prefix "postgresql@$1" 2>/dev/null || echo "/opt/homebrew/opt/postgresql@$1")/bin"
}
PG_BIN="${PG_BIN:-$(bin_of "$PG_MAJOR")}"
[[ -x "$PG_BIN/pg_ctl" ]] || { echo "postgres $PG_MAJOR binaries not found in $PG_BIN (brew install postgresql@$PG_MAJOR / apt install postgresql-$PG_MAJOR, or set PG_BIN)"; exit 1; }

# Stop a cluster of another major version with its own pg_ctl if still installed, else by the postmaster pid.
stop_foreign() {
  local ver="$1" old_bin
  old_bin="$(bin_of "$ver")"
  if [[ -x "$old_bin/pg_ctl" ]]; then
    "$old_bin/pg_ctl" -D "$DATA" -m fast stop >/dev/null 2>&1 || true
  elif [[ -f "$DATA/postmaster.pid" ]]; then
    kill -INT "$(head -1 "$DATA/postmaster.pid")" 2>/dev/null || true
    sleep 2
  fi
}

start() {
  if [[ -f "$DATA/PG_VERSION" ]]; then
    local ver
    ver="$(cat "$DATA/PG_VERSION")"
    if [[ "$ver" != "$PG_MAJOR" ]]; then
      echo "db.sh: .local/pg holds a Postgres $ver cluster — stopping it and recreating on $PG_MAJOR (local dev data is dropped)" >&2
      stop_foreign "$ver"
      rm -rf "$DATA"
    fi
  fi
  if [[ ! -d "$DATA" ]]; then
    mkdir -p "$ROOT/.local"
    "$PG_BIN/initdb" -D "$DATA" -U postgres --auth=trust -E UTF8 --locale=C >/dev/null
  fi
  if ! "$PG_BIN/pg_ctl" -D "$DATA" status >/dev/null 2>&1; then
    # PG 17 on macOS aborts ("postmaster became multithreaded") without a valid LC_ALL.
    LC_ALL="${KOLES_PG_LC_ALL:-en_US.UTF-8}" "$PG_BIN/pg_ctl" -D "$DATA" -l "$ROOT/.local/pg.log" -o "-p $PORT -k /tmp -c max_connections=200" -w start >/dev/null
  fi
  for db in koles koles_test; do
    "$PG_BIN/psql" -h localhost -p "$PORT" -U postgres -tAc "select 1 from pg_database where datname='$db'" postgres | grep -q 1 \
      || "$PG_BIN/createdb" -h localhost -p "$PORT" -U postgres "$db"
  done
  echo "postgres $("$PG_BIN/postgres" --version | awk '{print $3}') on :$PORT (dbs: koles, koles_test)"
}

case "${1:-start}" in
  start) start ;;
  stop) "$PG_BIN/pg_ctl" -D "$DATA" -m fast stop ;;
  status) "$PG_BIN/pg_ctl" -D "$DATA" status ;;
  reset) "$PG_BIN/pg_ctl" -D "$DATA" -m fast stop 2>/dev/null || true; rm -rf "$DATA"; start ;;
  psql) shift; exec "$PG_BIN/psql" -h localhost -p "$PORT" -U postgres "${1:-koles}" ;;
  bin) echo "$PG_BIN" ;;
  *) echo "usage: db.sh start|stop|status|reset|psql [db]|bin"; exit 1 ;;
esac
