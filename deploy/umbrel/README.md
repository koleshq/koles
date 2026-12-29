# Koles on Umbrel

Before this folder goes into a store:

1. **Digest.** Umbrel pins every image as `tag@sha256:…` of the multi-platform index. Once v0.4.0 is published:
   `docker buildx imagetools inspect ghcr.io/koleshq/koles:v0.4.0`, and add the digest to `server.image`. Postgres has its digest.
2. **Port.** 8247 was free in the official store on 2026-12-29. Check again.
3. **`id`.** In a community store it starts with the store's id: `<store>-koles`. The folder and `APP_HOST` follow it.
4. **Icon, gallery, `submitter`, `submission`** are empty on purpose.

`PROXY_AUTH_ADD: "false"` needs a reason in the pull request: Koles has its own sign-in; teammates have no Umbrel login and MCP clients
cannot send one.

Known limits: the setup link is only in the app's log, which falls short of Umbrel's "no log files" standard. Sign-in works at
`http://<device>.local:8247` only, not by IP address.

Open: whether Umbrel's proxy sets `X-Forwarded-For` as its last entry. Until that is checked `KOLES_TRUST_PROXY` and `KOLES_CLIENT_IP_HEADER`
stay commented out in `docker-compose.yml`: the sign-in
limit then counts everybody as one client, which is strict but safe. If the header arrives, Koles says so in its log.
