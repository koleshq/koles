# Deploy Koles

Templates for eight platforms. Each starts the same two containers — Koles and its own Postgres 17 — at one pinned release, with the
same settings, and none of them touches the Docker socket.

> **State.** The files follow each platform's format, and CI checks what it can (below). None has been deployed on its platform yet, and
> none is in a marketplace. They name `v0.4.0`: until that release is out, the image does not exist. It is also the
> oldest one they work with: earlier releases need SMTP and a password inside `DATABASE_URL`.

| Platform | Files | Secrets | What to know first |
|---|---|---|---|
| [Coolify](coolify/) | `docker-compose.yml` | made by Coolify | Paste it into **Docker Compose Empty** |
| [Dokploy](dokploy/) | `docker-compose.yml`, `template.toml`, `meta.json` | made by Dokploy | Set `KOLES_PUBLIC_URL` to `https://…` once the domain has a certificate |
| [Umbrel](umbrel/) | `docker-compose.yml`, `umbrel-app.yml`, `exports.sh` | derived by the device | The setup link is only in the app's log. The store also needs the digest of the image |
| [CasaOS / ZimaOS](casaos/) | `docker-compose.yml` | made on the first start | Set `KOLES_PUBLIC_URL` to the address you open |
| [Portainer](portainer/) | `docker-compose.yml`, `templates.json` | you make two | Listens on 127.0.0.1 until you change `KOLES_BIND` |
| [Railway](railway/) | `railway.toml`, `README.md` | made by a template | Railway is retiring `railway.toml`: set the service up by the README |
| [Render](render/) | `render.yaml` | made by Render | Two paid services and two paid disks |
| [Fly.io](fly/) | `fly.toml`, `postgres.toml`, `README.md` | you make two | Command line; two machines that stay on and two volumes, all paid |

On a server of your own the shortest way is [`kolesctl install`](../README.md#kolesctl), or the repository's `docker-compose.yml`.

## Settings

| Variable | |
|---|---|
| `DATABASE_URL` | `postgres://koles@<host>:5432/koles`. The login must be a **superuser** of Postgres 17: Koles creates its own roles. Managed databases often have none, so every template brings its own Postgres |
| `KOLES_PG_PASSWORD` | The password for a `DATABASE_URL` that has none. It needs no percent-encoding |
| `KOLES_AUTH_SECRET` | Signs sessions, at least 32 characters. Changing it signs everybody out |
| `KOLES_PUBLIC_URL` | The one address people open, with the scheme and without a path. Sign-in does not work at another |
| `KOLES_ADMIN_EMAIL` | The first administrator. With a mail server, never leave it empty: the first person to sign in would get the first account |
| `KOLES_SMTP_HOST`, `_FROM`, `_PORT`, `_USER`, `_PASS` | Optional at first, see below. Port 465 means TLS from the first byte, any other port STARTTLS |
| `KOLES_TRUST_PROXY` | `1` behind exactly one proxy that sets `X-Forwarded-For` |
| `KOLES_CLIENT_IP_HEADER` | Instead of it, where the platform names the client in a header of its own (Fly.io: `fly-client-ip`) |

Render cannot put a host name into `DATABASE_URL`, so its template uses `KOLES_PG_HOST`, `_PORT`, `_USER`, `_PASSWORD` and `KOLES_DB_NAME`.
The rest is in [`.env.example`](../.env.example).

## The first administrator

Without a mail server Koles prints a link while nobody has an account:

```
Open this link to create the first administrator:

  https://koles.example.com/setup?token=…
```

Find it in the log of the Koles container, open it within an hour, and you are in. It works once; restart Koles for a new one.

That is enough for one person on one device. **To invite people, or to sign in anywhere else, you need SMTP**: Koles sends sign-in codes by
email. Until then stay signed in. If you did sign out, set `KOLES_SMTP_*`, restart, and sign in with a code.

## Memory, disk, processor

Measured before v0.3.0, not a tested minimum: Koles 142 MB idle and 173 MB under load, Postgres 33–47 MB with an empty database, more as data
grows. `linux/amd64` and `linux/arm64`. Keep both volumes in your backups: `/data` and the one of Postgres.

## What is checked, and what is not

CI parses every file, checks the versions and variables, runs `docker compose config` on the Compose ones, and starts two of them for
real on amd64 and arm64: the one of `kolesctl` and CasaOS. By hand they were checked against the published schemas of Compose, Render,
Railway and Fly.io. Not checked: the platforms themselves — their proxies, disks, limits and forms.
