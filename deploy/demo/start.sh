#!/bin/bash
# Postgres 17 and Koles in one container, for the demo alone (KOLES_DEMO=1). The database is made anew on every start: whatever a
# visitor left in an earlier life of the container is gone, and no secret outlives it.
set -euo pipefail
PGBIN="${PGBIN:-/usr/lib/postgresql/17/bin}"
DIR="${KOLES_DEMO_DIR:-/var/lib/koles-demo}"
PGPORT="${KOLES_DEMO_PGPORT:-5432}"
# Postgres has no TCP port, only a socket in this folder. On Render something sent HTTP to it on 127.0.0.1, most likely the search for
# open ports, and Postgres wrote "invalid length of startup packet" each time.
RUN="$DIR/run"
# The folder is part of the database's address and of its socket's name, for which Linux has 107 bytes.
SOCKET="$RUN/.s.PGSQL.$PGPORT"
if [[ ! "$DIR" =~ ^/[A-Za-z0-9._/-]+$ || ${#SOCKET} -gt 107 ]]; then
  echo "koles-demo: KOLES_DEMO_DIR must be an absolute path of Latin letters, digits and . _ - / only, no longer than $((107 - ${#SOCKET} + ${#DIR})) characters: $DIR" >&2
  exit 1
fi
# In the container each program has a user of its own; outside it (a test on a developer's machine) there is one. It does not come
# back: for `( )`, or for the background, where $! is then the program itself and gets the signals.
as() { local user="$1"; shift; [ "$(id -u)" != 0 ] || exec setpriv --reuid="$user" --regid="$user" --init-groups "$@"; exec "$@"; }
random() { od -An -N32 -tx1 /dev/urandom | tr -d ' \n'; }

# What is in the folder is deleted here on every start, so it must be a demo's: made empty, and marked from then on.
MARK="$DIR/.koles-demo-container"
mkdir -p "$DIR"
if [ ! -e "$MARK" ] && [ -n "$(ls -A "$DIR")" ]; then
  echo "koles-demo: $DIR has files in it that are not a demo's, and a demo deletes what is there: give it an empty KOLES_DEMO_DIR" >&2
  exit 1
fi
echo "The container of a Koles demo deletes what is in this folder on every start." > "$MARK"
rm -rf "$DIR/pg" "$DIR/files" "$RUN"
mkdir "$DIR/files" "$RUN"
[ "$(id -u)" != 0 ] || { chown postgres:postgres "$DIR" "$RUN"; chown node:node "$DIR/files"; }
KOLES_PG_PASSWORD="$(random)"
export KOLES_PG_PASSWORD KOLES_AUTH_SECRET="${KOLES_AUTH_SECRET:-$(random)}"
# a folder as the host, percent-encoded, is a socket for the server, kolesctl and libpq alike; the port is part of its name
export DATABASE_URL="postgres://koles@${RUN//\//%2F}:$PGPORT/koles" KOLES_FILES_DIR="$DIR/files"

(umask 077; printf %s "$KOLES_PG_PASSWORD" > "$DIR/password")
[ "$(id -u)" != 0 ] || chown postgres "$DIR/password"
(as postgres "$PGBIN/initdb" -D "$DIR/pg" --username=koles --pwfile="$DIR/password" --auth=scram-sha-256 --encoding=UTF8 --locale=C.UTF-8 --no-sync >/dev/null)
rm "$DIR/password"
# for `kolesctl demo reset --env-file` from a shell in the container; the server's user knows all of it anyway
(umask 077; printf 'DATABASE_URL=%s\nKOLES_PG_PASSWORD=%s\n' "$DATABASE_URL" "$KOLES_PG_PASSWORD" > "$DIR/env")
[ "$(id -u)" != 0 ] || chown node "$DIR/env"
# Sized for 512 MB beside Koles. fsync is off: after a crash the database is made again, never repaired.
as postgres "$PGBIN/postgres" -D "$DIR/pg" -p "$PGPORT" -c listen_addresses= -c unix_socket_directories="$RUN" \
  -c shared_buffers=48MB -c work_mem=2MB -c maintenance_work_mem=32MB -c max_connections=60 -c max_wal_size=128MB -c min_wal_size=32MB -c wal_level=minimal -c max_wal_senders=0 \
  -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c jit=off -c max_parallel_workers_per_gather=0 -c autovacuum_max_workers=1 &
db=$!
for _ in $(seq 120); do "$PGBIN/pg_isready" -q -h "$RUN" -p "$PGPORT" -U koles && break; sleep 0.5; done
PGPASSWORD="$KOLES_PG_PASSWORD" "$PGBIN/createdb" -h "$RUN" -p "$PGPORT" -U koles koles

export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=256}"
cd "${KOLES_DEMO_APP:-/app}"
HOME=/tmp as node node apps/server/src/main.ts &
app=$!
# Koles first: it finishes its requests while the database is still there
stop() { kill -TERM "$app" 2>/dev/null || true; wait "$app" || true; kill -INT "$db" 2>/dev/null || true; wait "$db" || true; }
trap 'stop; exit 0' TERM INT
# when either ends, the container ends, and the platform starts it again with new data
wait -n "$app" "$db" || true
stop
exit 1
