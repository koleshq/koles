#!/bin/bash
source /app/pkg/env.sh

export KOLES_PUBLIC_URL="$CLOUDRON_APP_ORIGIN"
# one proxy, Cloudron's, and no other way to the port
export KOLES_TRUST_PROXY=1
if [ -n "${CLOUDRON_MAIL_SMTP_SERVER:-}" ]; then
  # the TLS port: Koles sends no password over a connection without TLS
  export KOLES_SMTP_HOST="$CLOUDRON_MAIL_SMTP_SERVER" KOLES_SMTP_PORT="$CLOUDRON_MAIL_SMTPS_PORT" KOLES_SMTP_SECURE=1
  export KOLES_SMTP_USER="$CLOUDRON_MAIL_SMTP_USERNAME" KOLES_SMTP_PASS="$CLOUDRON_MAIL_SMTP_PASSWORD" KOLES_SMTP_FROM="$CLOUDRON_MAIL_FROM"
fi

[ -s "$PGDATA/PG_VERSION" ] || db_create
db_run &
db=$!
db_wait
psql() { PGPASSWORD="$KOLES_PG_PASSWORD" "$PGBIN/psql" -h 127.0.0.1 -U koles -d postgres -Atqc "$1"; }
[ "$(psql "select count(*) from pg_database where datname = 'koles'")" = 1 ] || psql "create database koles"

HOME=/tmp gosu cloudron node apps/server/src/main.ts &
app=$!
# Koles first: it finishes its requests while the database is still there
stop() { kill -TERM "$app" 2>/dev/null || true; wait "$app" || true; db_stop || true; }
trap 'stop; exit 0' TERM INT
# when either ends, the container ends, and Cloudron starts it again
wait -n "$app" "$db" || true
stop
exit 1
