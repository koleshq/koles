#!/bin/bash
# Before the app starts, with /app/data from the backup: a new cluster, and the dump into it.
source /app/pkg/env.sh
from="$(find "$BACKUP" -mindepth 1 -maxdepth 1 -name 'koles-*' | sort | tail -n 1)"
[ -n "$from" ] || { echo "there is no dump in $BACKUP" >&2; exit 1; }
# what is there is moved aside, not deleted
[ ! -e "$PGDATA" ] || mv "$PGDATA" "$PGDATA.before-$(date +%s)"
db_create
db_run &
db_wait
code=0
kolesctl restore "$from" --yes || code=$?
db_stop
exit "$code"
