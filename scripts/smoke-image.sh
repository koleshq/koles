#!/usr/bin/env bash
# The image as people get it: installed by kolesctl, set up by the printed link, checked, backed up and restored; then on a
# /data that root owns, and as the CasaOS template starts it. Needs Docker, Node and root (sudo) — made for a CI machine.
#   bash scripts/smoke-image.sh <image>
set -euo pipefail # a check stands on a line of its own: a failed `check && echo` would not stop the script
cd "$(dirname "$0")/.."
IMAGE="${1:?usage: smoke-image.sh <image>}"
ctl() { node packages/cli/src/main.ts "$@"; }
say() { printf '\n== %s\n' "$*"; }
VERSION="$(ctl --version)"
WORK="$(mktemp -d)"
AT="$WORK/koles"
dc() { docker compose --project-directory "$AT" "$@"; }
finish() {
  code=$?
  if [ "$code" != 0 ]; then dc logs --tail 60 2>/dev/null || true; docker compose -p koles-casaos logs --tail 60 2>/dev/null || true; fi
  dc down -v >/dev/null 2>&1 || true
  docker compose -p koles-casaos down -v >/dev/null 2>&1 || true
  exit "$code"
}
trap finish EXIT
# the release does not exist yet: this image stands in for it, and nothing is pulled
docker tag "$IMAGE" "ghcr.io/koleshq/koles:$VERSION"

say "the server runs as node, whoever owns /data"
sudo mkdir -p "$WORK/rooted"
docker run --rm -v "$WORK/rooted:/data" "$IMAGE" sh -c 'test "$(id -u)" = 1000 && touch /data/files/x && echo ok: root-owned'
docker run --rm --user 1000:1000 "$IMAGE" sh -c 'test "$(id -u)" = 1000 && touch /data/files/x && echo ok: --user 1000'

say "kolesctl install, first start without a mail server"
ctl install --dir "$AT" --url http://localhost:8080 --no-start
# a folder of files of the operator's own: the backup has to find it
echo KOLES_FILES_DIR=/data/uploads >> "$AT/.env"
dc up -d --wait --wait-timeout 120
docker top "$(dc ps -q koles)" -eo pid,user:20,args | tee "$WORK/top"
# by the init process (root, it only passes signals on) and by the server itself
grep 'src/main.ts' "$WORK/top" | grep -v docker-init | awk '$2 == "root" { bad = 1 } END { exit bad || !NR }'
echo "ok: the server is not root"
LINK="$(dc logs --no-log-prefix koles | grep -o 'http://localhost:8080/setup#token=[A-Za-z0-9_-]*')"
TOKEN="${LINK#*token=}"
curl -fsS "$LINK" | grep '<div id="root"' >/dev/null
claim() { curl -sS -o "$WORK/answer" -w '%{http_code}' -H 'origin: http://localhost:8080' -H 'content-type: application/json' -d "{\"token\":\"$TOKEN\",\"name\":\"Ada\",\"email\":\"ada@example.com\",\"space\":\"Lab\"}" http://localhost:8080/v1/auth/bootstrap; }
test "$(claim)" = 201
echo "ok: the link made the first administrator"
test "$(claim)" = 403
echo "ok: it works once"

say "kolesctl doctor"
ctl doctor --dir "$AT"

say "kolesctl backup and restore"
name() { dc exec -T db psql -U koles -d koles -Atc "select name from core.account where kind = 'person'"; }
dc exec -T --user node koles sh -c 'echo kept > /data/uploads/marker'
ctl backup --dir "$AT" --to "$WORK/backups"
dc exec -T db psql -U koles -d koles -qc "update core.account set name = 'Changed' where kind = 'person'"
dc exec -T --user node koles sh -c 'echo changed > /data/uploads/marker'
ctl restore "$WORK"/backups/koles-* --dir "$AT" --yes
dc up -d --wait --wait-timeout 120
test "$(name)" = Ada
test "$(dc exec -T koles cat /data/uploads/marker)" = kept
echo "ok: restored"
ctl doctor --dir "$AT"

say "files outside the volume are never a backup without them"
sed -i 's#^KOLES_FILES_DIR=.*#KOLES_FILES_DIR=/srv/uploads#' "$AT/.env"
if ctl backup --dir "$AT" --to "$WORK/outside" 2> "$WORK/refused"; then echo "the backup succeeded"; exit 1; fi
grep 'is in no volume' "$WORK/refused"
test -z "$(ls "$WORK/outside")"
sed -i 's#^KOLES_FILES_DIR=.*#KOLES_FILES_DIR=/data/uploads#' "$AT/.env"
echo "ok: refused"

say "kolesctl import, twice"
node --input-type=module - "$PWD/packages/cli/test/fixtures.ts" "$WORK/slack.zip" <<'JS'
import fs from 'node:fs';
const { zipOf } = await import(process.argv[2]);
const file = { id: 'F1', name: 'a.txt', mimetype: 'text/plain', size: 5, mode: 'hosted' };
fs.writeFileSync(process.argv[3], zipOf({
  'users.json': [{ id: 'U1', name: 'ada', profile: { real_name: 'Ada', email: 'ada@example.com' } }],
  'channels.json': [{ id: 'C1', name: 'smoke', created: 1700000000, creator: 'U1', members: ['U1'] }],
  'smoke/2023-11-14.json': [{ type: 'message', user: 'U1', ts: '1700000000.000100', text: 'hello', files: [file] }],
  '__uploads/F1/a.txt': 'hello',
}));
JS
count() { node -e 'const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).counts; console.log(["messages", "files"].map((k) => `${c[k].imported}+${c[k].already}+${c[k].lost}`).join(" "))' "$1"; }
ctl import slack "$WORK/slack.zip" --dir "$AT" --report "$WORK/first.json"
test "$(count "$WORK/first.json")" = "1+0+0 1+0+0"
ctl import slack "$WORK/slack.zip" --dir "$AT" --report "$WORK/second.json"
test "$(count "$WORK/second.json")" = "0+1+0 0+1+0"
echo "ok: imported once"
dc down -v

say "the deploy templates are Compose projects"
export SERVICE_URL_KOLES=https://k.example.com SERVICE_PASSWORD_64_AUTH=x SERVICE_PASSWORD_64_POSTGRES=x KOLES_PUBLIC_URL=https://k.example.com KOLES_AUTH_SECRET=x POSTGRES_PASSWORD=x KOLES_ADMIN_EMAIL=a@example.com KOLES_DOMAIN=k.example.com
export DEVICE_DOMAIN_NAME=umbrel.local APP_PROXY_PORT=8247 APP_KOLES_AUTH_SECRET=x APP_KOLES_POSTGRES_PASSWORD=x APP_DATA_DIR=/tmp/umbrel
for p in coolify dokploy portainer casaos truenas elestio cloud; do docker compose -f "deploy/$p/docker-compose.yml" config -q; echo "ok: $p"; done
# Umbrel adds the image of its proxy itself
printf 'services:\n  app_proxy:\n    image: scratch\n' > "$WORK/proxy.yml"
docker compose -f deploy/umbrel/docker-compose.yml -f "$WORK/proxy.yml" config -q
echo "ok: umbrel"

say "CasaOS: secrets of its own, folders of root"
docker compose -p koles-casaos -f deploy/casaos/docker-compose.yml up -d --wait --wait-timeout 120
curl -fsS http://localhost:8247/v1/health
docker compose -p koles-casaos -f deploy/casaos/docker-compose.yml logs koles | grep '/setup#token=' >/dev/null
sudo sh -c 'cat /DATA/AppData/koles/secrets/auth /DATA/AppData/koles/secrets/postgres | wc -c' | grep -qx 128
# a second start keeps them
docker compose -p koles-casaos -f deploy/casaos/docker-compose.yml restart
docker compose -p koles-casaos -f deploy/casaos/docker-compose.yml up -d --wait --wait-timeout 120
curl -fsS http://localhost:8247/v1/health
echo " ok"
# as people run it: nothing exported first, so doctor must find both secrets where the server does
docker exec "$(docker compose -p koles-casaos -f deploy/casaos/docker-compose.yml ps -q koles)" kolesctl doctor
echo "ok: doctor in the CasaOS container"
