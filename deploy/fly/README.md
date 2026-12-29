# Koles on Fly.io

Two apps: Koles and its Postgres 17. **Paid resources:** two machines that stay on and two volumes. See Fly.io's pricing before you start.

Choose two names and a region, and put them into `fly.toml` (`app`, `primary_region`, `KOLES_PUBLIC_URL`, `DATABASE_URL`) and
`postgres.toml` (`app`, `primary_region`). In this folder:

```sh
DB=koles-db APP=koles REGION=fra          # your names
PASSWORD="$(openssl rand -hex 24)"

fly apps create "$DB"
fly volumes create koles_db --app "$DB" --region "$REGION" --size 5
fly secrets set --app "$DB" --stage POSTGRES_PASSWORD="$PASSWORD"
fly deploy --config postgres.toml --ha=false

fly apps create "$APP"
fly volumes create koles_files --app "$APP" --region "$REGION" --size 5
fly secrets set --app "$APP" --stage KOLES_PG_PASSWORD="$PASSWORD" KOLES_AUTH_SECRET="$(openssl rand -hex 32)" KOLES_ADMIN_EMAIL=you@example.com
fly deploy --config fly.toml --ha=false

fly logs --app "$APP"                     # the setup link
```

- One machine each (`--ha=false`): a volume belongs to one machine.
- Mail later: `fly secrets set KOLES_SMTP_HOST=… KOLES_SMTP_FROM=… KOLES_SMTP_USER=… KOLES_SMTP_PASS=…`. The port is 587 with
  STARTTLS; `KOLES_SMTP_PORT=465` means TLS from the first byte.
- The volumes are yours to back up. Fly.io's snapshots help, a dump is safer. `pg_dumpall` also saves the roles
  Koles made: `fly ssh console --app "$DB" -C "pg_dumpall -U koles" > koles.sql`. The uploads are on the other volume.
- Not verified on Fly.io: this guide was written from its documentation.
