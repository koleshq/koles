# Deploy Koles

Templates for the platforms below. Each starts Koles and a Postgres 17 of its own at one pinned release, with the same settings, and none of them
touches the Docker socket.

> **State.** The files follow each platform's format, and are checked as said [below](#what-is-checked-and-what-is-not). None has been deployed on its
> platform yet, and none is in a marketplace. They name `v0.6.1`: until that release is out, the image does not exist.
> The oldest release they work with is v0.4.0: earlier ones need SMTP and a password inside `DATABASE_URL`.

| Platform | Files | Secrets | What to know first |
|---|---|---|---|
| [Coolify](coolify/) | `docker-compose.yml` | made by Coolify | Paste it into **Docker Compose Empty** |
| [Dokploy](dokploy/) | `docker-compose.yml`, `template.toml`, `meta.json` | made by Dokploy | Set `KOLES_PUBLIC_URL` to `https://…` once the domain has a certificate |
| [Umbrel](umbrel/) | `docker-compose.yml`, `umbrel-app.yml`, `exports.sh` | derived by the device | The setup link is only in the app's log |
| [CasaOS / ZimaOS](casaos/) | `docker-compose.yml` | made on the first start | Set `KOLES_PUBLIC_URL` to the address you open |
| [Portainer](portainer/) | `docker-compose.yml`, `templates.json` | you make two | Listens on 127.0.0.1 until you change `KOLES_BIND` |
| [Unraid](unraid/) | `koles.xml`, `koles-postgres.xml`, `ca_profile.xml` | you make two | Two templates: install the database first |
| [TrueNAS](truenas/) | `docker-compose.yml` | made on the first start | **Install via YAML**; set `KOLES_PUBLIC_URL` in it first |
| [Runtipi](runtipi/) | `koles/` with `config.json`, `docker-compose.json`, `metadata/` | made by Runtipi | Sign-in works at one address: the domain, or the local one |
| [CapRover](caprover/) | `koles.yml` | made by CapRover | Paste it into **One-Click Apps → Template**, then enable HTTPS before you open Koles |
| [Cosmos](cosmos/) | `cosmos-compose.json`, `description.json` | made by Cosmos | Its own login stays off: MCP clients could not pass it |
| [Cloudron](cloudron/) | `CloudronManifest.json`, `Dockerfile`, scripts | made on the first start | An image of its own, with Postgres 17 inside; mail works from the start |
| [Elestio](elestio/) | `elestio.yml`, `docker-compose.yml` | made on the first start | Deploy it from a Git repository with these two files in its root |
| [Cloud server](cloud/): Hetzner, DigitalOcean, … | `cloud-init.yaml`, `koles-setup` | made on the server | Koles with HTTPS on a new Ubuntu server; you need a domain |
| [DigitalOcean Marketplace](digitalocean/) | `koles.pkr.hcl` | made on the Droplet | Builds the image of a listing; to run Koles take the line above |
| [YunoHost](yunohost/) | `manifest.toml`, plan | — | Not installable yet: its package has to be a repository of its own |
| [Railway](railway/) | `railway.toml`, `README.md` | made by a template | Railway is retiring `railway.toml`: set the service up by the README |
| [Render](render/) | `render.yaml` | made by Render | Two paid services and two paid disks |
| [Fly.io](fly/) | `fly.toml`, `postgres.toml`, `README.md` | you make two | Command line; two machines that stay on and two volumes, all paid |

[`demo/`](demo/) is not for a Koles of your own: it is the public demo, which wipes its data on a schedule.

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
| `KOLES_CLIENT_IP_HEADER` | Instead of it, where the platform names the client in a header of its own (Fly.io: `fly-client-ip`, Render: `cf-connecting-ip`) |

Render cannot put a host name into `DATABASE_URL`, so its template uses `KOLES_PG_HOST`, `_PORT`, `_USER`, `_PASSWORD` and `KOLES_DB_NAME`, and
the server builds the address from them.
These are the names v0.6.1 reads. The rest is in [`.env.example`](../.env.example); a Compose file passes on only the variables it lists, so add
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

Measured on the v0.5.0 image (amd64, three clean installs), not a tested minimum: Koles 158 MiB idle, up to 313 MiB while 10 clients sent about 65
requests a second for 18 seconds, and about 335 MiB for a moment at startup. Postgres takes 59–62 MiB with an empty database, more as data grows. The
image is a 97 MB download and 316 MB unpacked. Keep both volumes in your backups: `/data` and the one of Postgres.

## Questions

**Which image do I get on ARM?** The same tag. A release is one multi-platform index with `linux/amd64` and `linux/arm64`. To pin it by digest:
`docker buildx imagetools inspect ghcr.io/koleshq/koles:v0.6.1`.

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
that adds it. Coolify, Dokploy, CapRover, Cloudron and the Caddy of `cloud/` put one in front. Fly.io lets clients add entries, and on Render the last address is a
proxy of its own, so their templates use `KOLES_CLIENT_IP_HEADER`. If you deployed Render's template with v0.5.1 or older, remove `KOLES_TRUST_PROXY` from the service and add
`KOLES_CLIENT_IP_HEADER` with the value `cf-connecting-ip`: until then everybody shares one sign-in limit. For Railway `1` is our reading of its documentation, not tested there. Umbrel, Cosmos, Runtipi and Elestio leave it off until their proxies are checked, and Portainer, Unraid and TrueNAS until you say so:
the variable is empty by default, because with `KOLES_BIND=0.0.0.0` a `1` would let clients choose their own address. While it is off behind a proxy, everybody shares one sign-in limit, and one
outsider can use it up for all. The Runtipi form has no field for it: if you expose the app through Runtipi's Traefik and nobody can reach
its port past that proxy, add `KOLES_TRUST_PROXY` with the value `1` to the environment of `koles` in the app's `docker-compose.json`.

**Where are the files?** The Portainer stack is `deploy/portainer/docker-compose.yml`. The Render Blueprint is `deploy/render/render.yaml`, not in the
root: give that path in **New → Blueprint**. Whether a deploy button accepts such a path has not been tested.

**Who moves the versions?** The Koles maintainers, with each release. Postgres is pinned to one release, `postgres:17.12`, and changed by hand to a newer
17.x after the tests pass. The Koles version is in `packages/core/kernel/src/version.ts`, and a test fails while a template, `server.json`, the site's catalogue or
its front page names another one. Copies in a marketplace do not follow by themselves: each needs its own update after a release.

**How do I back these up?** `kolesctl backup` and `restore` are for Docker Compose on your own server (`--dir`), or for a machine that
reaches the database and the files (`DATABASE_URL`, `KOLES_FILES_DIR`). On a hosted platform use `pg_dumpall`, which also saves the roles, and copy `/data`.

## Before a release

The **Docker image** workflow also pushes the image to `docker.io/koleshq/koles`: the same tags and the same digest as on GHCR. In the settings of the
GitHub repository, **Secrets and variables → Actions**, it needs:

- [ ] The secret `DOCKERHUB_TOKEN`, required for the mirror: a Docker Hub access token with **Read & Write** for the organization `koleshq`. Without it
      the Docker Hub steps are skipped, the run stays green, and the release is on GHCR only.
- [ ] `DOCKERHUB_USERNAME`, a secret or a variable, if the token is a person's: the Docker ID it belongs to. Without it the workflow signs in as `koleshq`.
- [ ] For the description on Docker Hub more than Read & Write: the action that sends it asks for a personal token with **Read, Write & Delete**, of
      a user with Admin permission on the repository. With less the image is still pushed, and the run only warns that the page was not updated.
      There is one `DOCKERHUB_TOKEN` for both: such a token also pushes the image, and the workflow hands it to a third-party action,
      `peter-evans/dockerhub-description`, pinned to a commit. It can delete whatever its owner can on Docker Hub. We advise to keep the token at
      Read & Write and to edit the page by hand; a separate secret for the description would need a change of the workflow.

A version that is on GHCR is not built again. Running the workflow by hand or once more copies the published index to Docker Hub, and to `latest` if you
ask for it, with the digest unchanged. Only the input **rebuild** builds it anew: the tag then gets another digest, so pin the new one in
the files named below.

## After a release

For the maintainers, once the tag `vX.Y.Z` is pushed and the **Docker image** workflow has published it:

- [ ] Deploy the public demo by hand: in Render, the service `koles-demo`, **Manual Deploy**. Not before the image is published: the build names the new
      version. Then open <https://demo.koles.app> and enter once.
- [ ] Only now deploy the site: before the image exists it points at nothing, and its pages link to the demo.
- [ ] Check that the **MCP registry** workflow is green. It starts by itself after **Docker image** and publishes `server.json` as
      `io.github.koleshq/koles`, with no login. If it failed, run the workflow by hand
      with the tag. v0.3.1, from before this workflow, was published from a terminal: that takes a GitHub token with `read:org`, because
      the ordinary login of `mcp-publisher` does not reach the organization's name.
- [ ] Read the digest of the multi-platform index, the first `Digest:` line, not the one of a single platform:
      `docker buildx imagetools inspect ghcr.io/koleshq/koles:vX.Y.Z`
- [ ] Pin it in `deploy/umbrel/docker-compose.yml`, where `server.image` becomes `ghcr.io/koleshq/koles:vX.Y.Z@sha256:<digest>`, and in the first
      `FROM` of `deploy/cloudron/Dockerfile`. Do it in a commit after the tag: the digest does not exist before.
- [ ] Put the SHA-256 of the source archive into `deploy/yunohost/manifest.toml`:
      `curl -sL https://github.com/koleshq/koles/archive/refs/tags/vX.Y.Z.tar.gz | sha256sum`
- [ ] If `DOCKERHUB_TOKEN` is set, check that `docker buildx imagetools inspect docker.io/koleshq/koles:vX.Y.Z` prints the same first `Digest:`, and that
      <https://hub.docker.com/r/koleshq/koles> shows the README of the release. A token that has expired fails the run at the login, before anything is pushed: renew
      it and run the workflow again. If the image was on GHCR by then, it is copied and keeps its digest.
- [ ] Read the description on the package page of GitHub: it comes from the annotations of the index, first in the release after v0.5.0.
- [ ] Check that the pinned name pulls: `docker pull ghcr.io/koleshq/koles:vX.Y.Z@sha256:<digest>`
- [ ] At the next version bump take the old digest off together with the old tag: Docker follows the digest and ignores the tag.
- [ ] Once, after the first release newer than v0.5.0: remove the `KOLES_SMTP_FROM` line from the repository's `docker-compose.yml`. That release
      gives the trial mailbox a sender itself; v0.5.0 and older do not, and without the line an old trial install with one of them does not start.
      In `packages/cli/test/deploy.test.ts` a real mail server without a sender is then refused with the mailbox profile on, too.
- [ ] Update the copies in marketplaces; Umbrel has its own list in [`umbrel/README.md`](umbrel/README.md).

## Where each one is submitted

Nothing has been submitted. A listing is made in the marketplace's own repository or form, by a maintainer, after a test on the platform itself.
Rules as read on 2026-12-29: read them again on the day.

| Marketplace | Where | What goes there |
|---|---|---|
| Coolify | pull request to [coollabsio/coolify](https://github.com/coollabsio/coolify), `templates/compose/` | the file as `koles.yaml`, a logo |
| Dokploy | pull request to [Dokploy/templates](https://github.com/Dokploy/templates), `blueprints/koles/` | the folder |
| Umbrel | pull request to [getumbrel/umbrel-apps](https://github.com/getumbrel/umbrel-apps), or a community store of ours | [`umbrel/README.md`](umbrel/README.md) |
| CasaOS | pull request to [IceWhaleTech/CasaOS-AppStore](https://github.com/IceWhaleTech/CasaOS-AppStore), `Apps/Koles/` | the file, icon, screenshots |
| Portainer | no public store: people add the address of `templates.json` | nothing |
| Unraid | a public template repository of ours, then <https://ca.unraid.net/submit/new> | [`unraid/README.md`](unraid/README.md) |
| TrueNAS | an issue in [truenas/apps](https://github.com/truenas/apps) first, then a pull request to `ix-dev/community/koles/` | written anew in their catalogue format (`app.yaml`, `questions.yaml`, a template). Theirs asks whether an LLM wrote parts of it: say so |
| Runtipi | the official store takes no new apps: a store of ours, from [runtipi/example-appstore](https://github.com/runtipi/example-appstore) | the folder `koles/` into `apps/` |
| CapRover | [caprover/one-click-apps](https://github.com/caprover/one-click-apps), `public/v5/`, asks for 1,000 stars or 10,000 downloads: until then a repository of ours | `koles.yml` into `apps/`, `site/assets/koles-logo-512.png` as `logos/koles.png` |
| Cosmos | pull request to [azukaar/cosmos-servapps-official](https://github.com/azukaar/cosmos-servapps-official), `servapps/Koles/` | [`cosmos/README.md`](cosmos/README.md) |
| Cloudron | our own `CloudronVersions.json` at a public address; the App Store is the Cloudron team's decision | [`cloudron/README.md`](cloudron/README.md) |
| Elestio | no public form: <https://elest.io/contact>. They decide and write the catalogue entry | the folder, if they ask for it |
| Hetzner | Cloud Apps takes no new apps | nothing; `cloud/` is a guide of ours |
| DigitalOcean | Vendor Portal, with a vendor account | [`digitalocean/README.md`](digitalocean/README.md) |
| YunoHost | a repository `koles_ynh`, then a pull request to [YunoHost/apps](https://github.com/YunoHost/apps) | [`yunohost/README.md`](yunohost/README.md) |
| Railway, Render, Fly.io | Railway: publish a template from a project of ours. Render and Fly.io have no store for it | their folders |
| Docker Hub | a mirror of the GHCR image, pushed by the **Docker image** workflow once `DOCKERHUB_TOKEN` is set, see [Before a release](#before-a-release) | nothing by hand |

## What is checked, and what is not

CI parses every file, checks the versions and variables, runs `docker compose config` on the Compose ones, and starts two of them for
real on amd64 and arm64: the one of `kolesctl` and CasaOS.

By hand, once, on 2026-12-29, amd64:

- against the published schemas or validators: Render, Railway, Fly.io, Runtipi, YunoHost, Cosmos, CapRover, Cloudron, cloud-init, Packer. For Unraid there is only
  a validator on its website; the files follow its field reference. Elestio publishes no schema: the file follows a public template of theirs;
- started in plain Docker with what the platform would fill in, up to the first administrator and a restart: Unraid, TrueNAS, Runtipi, CapRover, Cosmos, Elestio, `cloud/`
  and Cloudron, the last with a backup and a restore.

Not checked: the platforms themselves — their proxies, disks, limits and forms. The DigitalOcean image has not been built.
