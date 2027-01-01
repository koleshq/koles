#!/usr/bin/env bash
# The container of the public demo (deploy/demo) within the limits of a free host: it starts, lets a visitor in, is wiped by
# kolesctl, starts again with new data and stops when told. Needs Docker.
#   bash scripts/smoke-demo.sh <image of Koles>
set -euo pipefail
cd "$(dirname "$0")/.."
KOLES="${1:?usage: smoke-demo.sh <image of Koles>}"
AT=http://localhost:8098
NAME=koles-demo-smoke
say() { printf '\n== %s\n' "$*"; }
finish() {
  code=$?
  [ "$code" = 0 ] || docker logs --tail 80 "$NAME" 2>&1 || true
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  exit "$code"
}
trap finish EXIT
up() { for _ in $(seq 180); do curl -fsS -o /dev/null "$AT/v1/health" 2>/dev/null && return; sleep 1; done; echo "it does not answer"; return 1; }
WORK="$(mktemp -d)"
enter() { curl -sS -c "$WORK/$1" -o "$WORK/$1.json" -w '%{http_code}' -X POST -H "origin: $AT" "$AT/v1/demo/enter"; }
# the space of a visitor, and what the server says to them about themselves
space() { sed -E 's/.*"space":"([^"]+)".*/\1/' "$WORK/$1.json"; }
me() { curl -sS -b "$WORK/$1" -o "$WORK/me.json" -w '%{http_code}' -H "x-koles-space: $(space "$1")" "$AT/v1/me"; }

say "the image, from $KOLES"
# the builder of the Docker daemon: it alone sees an image that is in no registry
docker buildx build --builder default --load --build-arg "KOLES_IMAGE=$KOLES" -t koles-demo:ci deploy/demo

say "a start in 512 MB, with half a processor"
docker run -d --name "$NAME" -m 512m --memory-swap 512m --cpus 0.5 -p 8098:8080 -e "KOLES_PUBLIC_URL=$AT" koles-demo:ci
up
# docker finds the container's programs by the PID column
docker top "$NAME" -eo pid,user:20,args | tee "$WORK/top"
grep -q 'src/main.ts' "$WORK/top"
if awk '$2 == "root" && /src\/main.ts|postgres/' "$WORK/top" | grep .; then echo "a program runs as root"; exit 1; fi
echo "ok: nobody is root but the start script"
# Koles' own port first: it shows that the check can find an open one
docker exec "$NAME" bash -c ': < /dev/tcp/127.0.0.1/8080'
if docker exec "$NAME" bash -c ': < /dev/tcp/127.0.0.1/5432' 2>/dev/null; then echo "Postgres has a TCP port"; exit 1; fi
echo "ok: Postgres has no TCP port"

say "a visitor"
test "$(enter ann)" = 201
test "$(me ann)" = 200
grep -q '"role":"member"' "$WORK/me.json"
grep -q '"demo":{"resetHours":6' "$WORK/me.json"
for i in 1 2 3 4 5; do test "$(enter "more$i")" = 201; done
# only their own workspace, and nothing to leave a file in
test "$(curl -sS -b "$WORK/more1" -o /dev/null -w '%{http_code}' -H "x-koles-space: $(space ann)" "$AT/v1/sync/bootstrap")" = 403
test "$(curl -sS -b "$WORK/ann" -o /dev/null -w '%{http_code}' -X POST -H "origin: $AT" -H 'content-type: image/png' -H "x-koles-space: $(space ann)" --data-binary 'x' "$AT/v1/files?parent=x&name=a.png")" = 404
docker stats --no-stream --format 'memory: {{.MemUsage}}' "$NAME"
test "$(docker inspect -f '{{.State.OOMKilled}} {{.RestartCount}}' "$NAME")" = "false 0"

say "a body without a length is refused at once; the app goes out compressed"
test "$(curl -sS -m 10 -o /dev/null -w '%{http_code}' -H "origin: $AT" -H 'transfer-encoding: chunked' -d '{}' "$AT/v1/commands/x")" = 411
JS="$(curl -fsS "$AT/" | grep -oE '/assets/[^"]+\.js' | head -1)"
curl -fsS -o /dev/null -D - -H 'accept-encoding: gzip' "$AT$JS" | tee "$WORK/js"
grep -qi '^content-encoding: gzip' "$WORK/js"
grep -qi '^cache-control: .*immutable' "$WORK/js"

say "a folder with somebody's files is left alone"
docker run --rm --entrypoint bash -e KOLES_DEMO_DIR=/data koles-demo:ci -c 'mkdir -p /data/files/t && echo real > /data/files/t/x && ! koles-demo && grep -q real /data/files/t/x'

say "kolesctl demo reset"
docker exec "$NAME" kolesctl demo reset --env-file /var/lib/koles-demo/env
test "$(me ann)" = 401
test "$(enter bob)" = 201

say "a restart begins with new data; a stop is a stop"
docker restart -t 30 "$NAME" >/dev/null
up
test "$(me bob)" = 401
docker stop -t 30 "$NAME" >/dev/null
test "$(docker inspect -f '{{.State.ExitCode}}' "$NAME")" = 0
echo "ok"
