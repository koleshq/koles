# The public demo of Koles in one container: the released image and a Postgres 17 beside the server. Its data is made on every
# start and wiped on a schedule, so it needs no volume, no database service and no secret. Not for real data.
#   docker build -t koles-demo deploy/demo && docker run --rm -p 8080:8080 -e KOLES_PUBLIC_URL=http://localhost:8080 koles-demo
ARG KOLES_IMAGE=ghcr.io/koleshq/koles:v0.6.1
FROM ${KOLES_IMAGE}
# v0.6.0 lets two people share a workspace by its cookie and takes files; an older release does not know KOLES_DEMO at all and would start
# as an ordinary server, open to the internet
RUN grep -q 'DEMO_ROUTES' /app/packages/core/kernel/src/demo/policy.ts 2>/dev/null || { echo "this release of Koles does not keep the visitors of a demo apart: take a newer one" >&2; exit 1; }
RUN apt-get update && apt-get install -y --no-install-recommends postgresql-common ca-certificates \
  && echo "create_main_cluster = false" > /etc/postgresql-common/createcluster.conf \
  && /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y \
  && apt-get install -y --no-install-recommends postgresql-17 \
  && rm -rf /var/lib/apt/lists/*
# Koles sends these instead when it is a demo: a third of the traffic, which a free host counts
RUN find /app/apps/web/dist -type f \( -name '*.js' -o -name '*.css' -o -name '*.html' -o -name '*.svg' -o -name '*.txt' \) -exec gzip -9 -k {} +
COPY start.sh /usr/local/bin/koles-demo
ENV KOLES_DEMO=1
ENTRYPOINT ["koles-demo"]
CMD []
