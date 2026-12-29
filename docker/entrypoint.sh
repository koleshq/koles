#!/bin/sh
# Koles never runs as root. The container starts as root only because Railway, Fly.io, CasaOS and any bind mount give it a
# /data that root owns: that folder goes to the user `node`, and everything after this line is that user's.
# A container started as another user (`user:` in Compose, runAsUser in Kubernetes) goes straight on.
set -e
# an empty value in .env would replace the folder of the image, and uploads would go outside the volume
export KOLES_FILES_DIR="${KOLES_FILES_DIR:-/data/files}"
if [ "$(id -u)" = 0 ]; then
  files="$KOLES_FILES_DIR"
  mkdir -p "$files"
  # a link is not followed: Koles itself may write in /data, and root must not give away what a link there points to
  for dir in /data "$files"; do
    [ "$(stat -c %u "$dir")" = "$(id -u node)" ] || { [ ! -L "$dir" ] && chown -h node:node "$dir"; } || echo "koles: $dir could not be given to the user node: uploads may fail" >&2
  done
  # files written by root before (a copied backup) are few and rare: only a wrong owner is changed
  find "$files" ! -user node -exec chown -h node:node {} + 2>/dev/null || true
  exec env HOME=/home/node setpriv --reuid=node --regid=node --init-groups "$@"
fi
exec "$@"
