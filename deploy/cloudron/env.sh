# shellcheck shell=bash
# Read by the three scripts beside it. Cloudron: the image is read-only; /app/data is in the backups; /var/lib/koles-db survives
# updates and is not, so backup.sh dumps it.
set -euo pipefail
export PGBIN=/usr/lib/postgresql/17/bin PGDATA=/var/lib/koles-db/17 PG_BIN=/usr/lib/postgresql/17/bin
export NODE_ENV=production PORT=8080 KOLES_SERVE_WEB=1 KOLES_FILES_DIR=/app/data/files
export DATABASE_URL=postgres://koles@127.0.0.1:5432/koles
BACKUP=/app/data/backup

# secrets are made on the first start, and are in the backups: a restored app keeps its sessions
mkdir -p /app/data/secrets /app/data/files "$BACKUP" /run/postgresql
for name in auth postgres; do
  [ -s "/app/data/secrets/$name" ] || (umask 077; openssl rand -hex 32 > "/app/data/secrets/$name")
done
KOLES_AUTH_SECRET="$(cat /app/data/secrets/auth)"
KOLES_PG_PASSWORD="$(cat /app/data/secrets/postgres)"
export KOLES_AUTH_SECRET KOLES_PG_PASSWORD
# Cloudron does not keep owners in /app/data
chown -R cloudron:cloudron /app/data
chown -R postgres:postgres /run/postgresql /var/lib/koles-db

db_create() {
  install -m 600 -o postgres /app/data/secrets/postgres /run/postgresql/password
  gosu postgres "$PGBIN/initdb" --username=koles --pwfile=/run/postgresql/password --auth=scram-sha-256 --encoding=UTF8 --locale=C.UTF-8 >/dev/null
  rm /run/postgresql/password
}
# for the background: exec, so that $! is Postgres itself
db_run() { exec gosu postgres "$PGBIN/postgres" -c listen_addresses=127.0.0.1 -c unix_socket_directories=/run/postgresql; }
db_stop() { gosu postgres "$PGBIN/pg_ctl" stop --mode=fast --wait --silent; }
db_wait() {
  for _ in $(seq 60); do "$PGBIN/pg_isready" -q -h 127.0.0.1 -U koles && return; sleep 1; done
  echo "the database did not start" >&2
  return 1
}
kolesctl() { HOME=/tmp gosu cloudron node /app/code/packages/cli/src/main.ts "$@"; }
