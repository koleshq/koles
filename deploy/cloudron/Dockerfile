# Koles for Cloudron. Its Postgres addon is version 18 and does not promise a superuser, and Koles needs one of Postgres 17: so the
# package brings its own. Everything of Koles comes from the released image.
FROM ghcr.io/koleshq/koles:v0.6.0@sha256:361388f8427cd77258f381a07acb84ed9a7c7fb276d73dc179960f5578c7c24c AS koles

FROM cloudron/base:6.0.3@sha256:ea744c8ea9444a4a04a5e73de8e9dff6e40c69f6c7d1992147e7674710d00979
RUN apt-get update && apt-get install -y --no-install-recommends postgresql-common \
  && echo "create_main_cluster = false" > /etc/postgresql-common/createcluster.conf \
  && /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y \
  && apt-get install -y --no-install-recommends postgresql-17 \
  && rm -rf /var/lib/apt/lists/*
COPY --from=koles /usr/local/bin/node /usr/local/bin/node
COPY --from=koles /app /app/code
COPY env.sh start.sh backup.sh restore.sh /app/pkg/
WORKDIR /app/code
CMD ["/app/pkg/start.sh"]
