# Koles on YunoHost

YunoHost installs apps without Docker, from a repository of their own (`YunoHost-Apps/koles_ynh`, made from
[example_ynh](https://github.com/YunoHost/example_ynh)). So this folder has a checked `manifest.toml` and the plan, not a working package.

**Ask first.** The catalog reviews open-core apps and AI features separately and may refuse. Koles is open core; this would be the AGPL edition only.

What the scripts have to do:

1. **Database.** Koles needs a superuser. In the cluster that all apps share it could read their data, so make one for Koles alone:
   `pg_createcluster 17 koles --start`, then a superuser `koles` with a password, and a database `koles`. Its port goes into `DATABASE_URL`.
2. **Build**, as in the [`Dockerfile`](../../Dockerfile): `corepack enable`, `pnpm install --frozen-lockfile`, `pnpm --filter @koles/web build`, then an
   install with `--prod` for the server and the CLI. A small server may not have the memory; a prebuilt archive, as `immich_ynh` uses, would avoid that.
3. **Service.** `node apps/server/src/main.ts` as the system user, with an environment file of mode 0600: `NODE_ENV=production`,
   `KOLES_PUBLIC_URL=https://<domain>`, `KOLES_AUTH_SECRET`, `DATABASE_URL`, `KOLES_PG_PASSWORD`, `KOLES_SERVE_WEB=1`, `KOLES_FILES_DIR=<data_dir>/files`,
   `KOLES_HOST=127.0.0.1`, `PORT`, and `KOLES_SMTP_*` for the mail server of YunoHost.
4. **nginx** at the root of the domain, with WebSocket. `KOLES_TRUST_PROXY=1` once it is checked that `X-Forwarded-For` ends with the client.
5. **Backup and restore** with `kolesctl backup` and `restore`, which read the same environment and have the Postgres 17 client there.
6. **Remove** drops the cluster of Koles, and nothing in the shared one.
7. After the install, show the setup link from the log of the service.

Then `package_check` and a pull request to [YunoHost/apps](https://github.com/YunoHost/apps) that adds the entry to `apps.toml`. Name the parts made with AI;
a person has to be able to explain every line.
