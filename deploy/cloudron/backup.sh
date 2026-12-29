#!/bin/bash
# Beside the running app, in its network: the database as a folder of kolesctl. The files are in /app/data already.
source /app/pkg/env.sh
kolesctl backup --to "$BACKUP" --no-files
# the new one is whole: the older ones may go
find "$BACKUP" -mindepth 1 -maxdepth 1 -name 'koles-*' | sort | head -n -1 | xargs -r rm -rf
