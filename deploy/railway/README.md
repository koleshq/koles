# Koles on Railway

Railway sets services up in its dashboard or from a template made there. `railway.toml` in this folder is for a fork that builds the
`Dockerfile`. Railway is retiring such files: its end date for them is **2027-01-01**, and before it only services that already used
them are served. Do not start with the file, whatever the date; use the values below.

**Service `koles`** — Docker image `ghcr.io/koleshq/koles:v0.5.1`, public networking on port 8080, volume at `/data`, health check
`/v1/health`, one replica.

| Variable | Value |
|---|---|
| `PORT` | `8080` |
| `KOLES_PUBLIC_URL` | `https://${{RAILWAY_PUBLIC_DOMAIN}}` (change it with your own domain) |
| `KOLES_AUTH_SECRET` | `${{secret(64, "abcdef0123456789")}}` |
| `KOLES_ADMIN_EMAIL` | asked |
| `DATABASE_URL` | `postgres://koles@${{db.RAILWAY_PRIVATE_DOMAIN}}:5432/koles` |
| `KOLES_PG_PASSWORD` | `${{db.POSTGRES_PASSWORD}}`: the server adds it to the address above |
| `KOLES_TRUST_PROXY` | `1` |
| `KOLES_SMTP_HOST`, `KOLES_SMTP_FROM`, `KOLES_SMTP_USER`, `KOLES_SMTP_PASS` | optional |
| `KOLES_SMTP_PORT` | optional: 587 with STARTTLS by default, 465 means TLS from the first byte |

**Service `db`** — Docker image `postgres:17.12`, no public networking, volume at `/var/lib/postgresql/data`.

| Variable | Value |
|---|---|
| `POSTGRES_USER`, `POSTGRES_DB` | `koles` |
| `POSTGRES_PASSWORD` | `${{secret(48, "abcdef0123456789")}}` |
| `PGDATA` | `/var/lib/postgresql/data/pgdata` |

The setup link is in the deploy log of `koles`.

- Railway allows outgoing SMTP on the Pro plan and above. On a lower one the setup link works, but codes and invites do not go out.
- Not verified: that `KOLES_TRUST_PROXY=1` reads the right client address behind Railway's proxy.
