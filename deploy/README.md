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
| `DATABASE_URL` | `postgres://koles@<host>:5432/koles`, without a password: the server adds `KOLES_PG_PASSWORD`. The login must be a **superuser** of Postgres 17: Koles creates its own roles. Managed databases often have none, so every template brings its own Postgres |
| `KOLES_PG_PASSWORD` | The database password, the same value as the `POSTGRES_PASSWORD` of the `db` service. The server encodes it and never logs it. A password inside `DATABASE_URL` wins over it |
| `KOLES_AUTH_SECRET` | Signs sessions, at least 32 characters. Changing it signs everybody out |
| `KOLES_AUTH_SECRET_FILE`, `KOLES_PG_PASSWORD_FILE` | A file that holds the value, instead of the variable: CasaOS uses them. The variable wins unless it is empty. The user Koles runs as (`node`, 1000) must be able to read the file |
| `KOLES_PUBLIC_URL` | The one address people open, with the scheme and without a path. Sign-in does not work at another. On Render it may stay unset: Koles then takes `RENDER_EXTERNAL_URL`, the onrender.com address that Render gives the service. With your own domain set it |
| `KOLES_ADMIN_EMAIL` | The first administrator. May stay empty, with a mail server too: then only the setup link makes the first account, and it asks for the address |
| `KOLES_SMTP_HOST`, `_FROM`, `_PORT`, `_USER`, `_PASS` | Optional at first, see below. `_USER` and `_PASS` go together |
| `KOLES_SMTP_SECURE` | Leave it empty: port 465 implies TLS from the first byte, any other port STARTTLS. `1` asks for TLS from the first byte on another port, `0` for STARTTLS on 465 |
| `KOLES_TRUST_PROXY` | `1` behind exactly one proxy that sets `X-Forwarded-For` |
| `KOLES_CLIENT_IP_HEADER` | Instead of it, where the platform names the client in a header of its own (Fly.io: `fly-client-ip`) |

Render cannot put a host name into `DATABASE_URL`, so its template uses `KOLES_PG_HOST`, `_PORT`, `_USER`, `_PASSWORD` and `KOLES_DB_NAME`, and
the server builds the address from them.
These are the names v0.4.0 reads. The rest is in [`.env.example`](../.env.example); a Compose file passes on only the variables it lists, so add
any other one, such as `KOLES_REGISTRATION_MODE`, to its `environment`.

## The first administrator

While nobody has an account, Koles prints a link if it has no mail server **or** `KOLES_ADMIN_EMAIL` is empty:

```
Open this link to create the first administrator:

  https://koles.example.com/setup#token=…
```

Find it in the log of the Koles container, open it within an hour, and you are in. It works once; restart Koles for a new one. It needs no variable of its own.
The log is the only place it appears, and the first person to sign in never becomes the administrator just by being first.

With a mail server and `KOLES_ADMIN_EMAIL` both set there is no link: that address signs in with a code.

Without a mail server that is enough for one person on one device, while that browser stays signed in: a session ends after 30 days without use, and
then nobody can sign in until there is a mail server. **To invite people, or to sign in anywhere else, you need SMTP**: Koles sends sign-in codes by
email. Until then stay signed in. If you did sign out, set `KOLES_SMTP_*`, restart, and sign in with a code. SMTP is set in the environment, not in the browser.

## Memory, disk, processor

Measured before v0.3.0, not a tested minimum: Koles 142 MB idle and 173 MB under load, Postgres 33–47 MB with an empty database, more as data
grows. Keep both volumes in your backups: `/data` and the one of Postgres.

## Questions

**Which image do I get on ARM?** The same tag. A release is one multi-platform index with `linux/amd64` and `linux/arm64`. To pin it by digest:
`docker buildx imagetools inspect ghcr.io/koleshq/koles:v0.4.0`. The digest exists once the release does.

**What does the health check cover?** `GET /v1/health` answers `{"ok":true}` while the server runs; the image and the templates rely on that path.
It does not ask the database, and there is no separate readiness check. The `db` service has its own, `pg_isready`. For the whole picture run
`kolesctl doctor` in the container: `docker exec <container> kolesctl doctor` needs nothing more, because every template gives the server its
settings as the container's own and none in a start command.

**Does `/data` need an owner?** No. The container starts as root, gives `/data` to the user `node` (1000) and drops to it. If you start it as
another user yourself, that user must be able to write there.

**My container has `cap_drop: ALL` or `runAsNonRoot`.** Since v0.4.0 the image starts as root to hand `/data` over, and dropping to `node` needs
capabilities. Start it as that user yourself: `user: "1000:1000"` in Compose, `runAsUser: 1000` in Kubernetes, with a `/data` that 1000 may write to.

**Can the database login be less than a superuser?** Not now. Koles creates its roles, one of them with `BYPASSRLS`, and gives functions to them.
`CREATEROLE` alone has not been tested and is not supported, and we do not promise it for later.

**Can I open Koles at several addresses?** No, at `KOLES_PUBLIC_URL` only. For a home server choose the name or the IP address, not both.

**What if Postgres starts later?** Koles waits for it up to 90 seconds, then stops with an error, and the platform's restart policy starts it
again. So the platforms without `depends_on` (Railway, Render, Fly.io) need no workaround. A wrong password or database name stops it at once.

**Is `KOLES_TRUST_PROXY=1` right for my platform?** Koles takes the last address in `X-Forwarded-For`, which is right behind exactly one proxy
that adds it. Coolify and Dokploy put one in front. Fly.io lets clients add entries, so its template uses `KOLES_CLIENT_IP_HEADER`. For Railway
and Render `1` is our reading of their documentation, not tested there. Umbrel leaves both off until its proxy is checked, and Portainer until you say so:
the variable is empty by default, because with `KOLES_BIND=0.0.0.0` a `1` would let clients choose their own address.

**Where are the files?** The Portainer stack is `deploy/portainer/docker-compose.yml`. The Render Blueprint is `deploy/render/render.yaml`, not in the
root: give that path in **New → Blueprint**. Whether a deploy button accepts such a path has not been tested.

**Who moves the versions?** The Koles maintainers, with each release. Postgres is pinned to one release, `postgres:17.12`, and changed by hand to a newer
17.x after the tests pass. The Koles version is in `packages/core/kernel/src/version.ts`, and a test fails while a template, `server.json` or the site's catalogue names another one. Copies
in a marketplace do not follow by themselves: each needs its own update after a release.

**How do I back these up?** `kolesctl backup` and `restore` are for Docker Compose on your own server (`--dir`), or for a machine that
reaches the database and the files (`DATABASE_URL`, `KOLES_FILES_DIR`). On a hosted platform use `pg_dumpall`, which also saves the roles, and copy `/data`.

## After a release

For the maintainers, once the tag `vX.Y.Z` is pushed and the **Docker image** workflow has published it:

- [ ] Only now deploy the site: before the image exists it points at nothing.
- [ ] Check that the **MCP registry** workflow is green. It starts by itself after **Docker image** and publishes `server.json` as
      `io.github.koleshq/koles`, with no login. If it failed, run the workflow by hand
      with the tag. v0.3.1, from before this workflow, was published from a terminal: that takes a GitHub token with `read:org`, because
      the ordinary login of `mcp-publisher` does not reach the organization's name.
- [ ] Read the digest of the multi-platform index, the first `Digest:` line, not the one of a single platform:
      `docker buildx imagetools inspect ghcr.io/koleshq/koles:vX.Y.Z`
- [ ] Pin it in `deploy/umbrel/docker-compose.yml`: `server.image` becomes `ghcr.io/koleshq/koles:vX.Y.Z@sha256:<digest>`, and the
      "RELEASE STEP" comment above it goes. Do it in a commit after the tag: the digest does not exist before.
- [ ] Check that the pinned name pulls: `docker pull ghcr.io/koleshq/koles:vX.Y.Z@sha256:<digest>`
- [ ] At the next version bump take the old digest off together with the old tag: Docker follows the digest and ignores the tag.
- [ ] Update the copies in marketplaces; Umbrel has its own list in [`umbrel/README.md`](umbrel/README.md).

## What is checked, and what is not

CI parses every file, checks the versions and variables, runs `docker compose config` on the Compose ones, and starts two of them for
real on amd64 and arm64: the one of `kolesctl` and CasaOS. By hand they were checked against the published schemas of Compose, Render,
Railway and Fly.io. Not checked: the platforms themselves — their proxies, disks, limits and forms.
