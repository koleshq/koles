#!/bin/sh
# kolesctl inside the image: docker compose exec koles kolesctl doctor. As the server's user, so it sees what the server sees.
exec koles-entrypoint node /app/packages/cli/src/main.ts "$@"
