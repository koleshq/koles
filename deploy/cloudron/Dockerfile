# Koles for Cloudron. Its Postgres addon is version 18 and does not promise a superuser, and Koles needs one of Postgres 17: so the
# package brings its own. Everything of Koles comes from the released image.
FROM ghcr.io/koleshq/koles:v0.5.0@sha256:4f1f71a1b107ec3f03910907f06ff861de3bf324a97714e0038d58f8bd18126a AS koles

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
