# Open-core model

Koles is team chat and a task tracker in one self-hosted server. There are two editions, and both run on your own infrastructure:

- **Self-Hosted Community**: free, AGPL-3.0. It is this repository.
- **Self-Hosted Pro**: paid, under a commercial license, with a license key. It is planned and **not on sale yet**.

Community is a complete product for a team that runs its own server, not a trial: **no user limit, no message-history limit, no
license key**. Pro adds what larger organisations have to ask for.

What this page says about Community describes the code in this repository. What it says about Pro is a plan, not a promise of dates or prices.

## Free: Self-Hosted Community

AGPL-3.0, Docker Compose, one app and one Postgres.

- **Unlimited users.** No seat counter and no feature that switches off at some team size.
- **Unlimited history.** Messages, files and tasks stay and stay searchable for as long as your disk holds them.
- **Full chat**: channels, direct messages, threads, mentions, reactions, files, voice messages, decisions
- **Full task tracker**: projects, cycles, list, board, calendar and timeline, recurring tasks, saved views
- **Spaces and permissions**: personal and team spaces, roles, guests, invites, private channels and projects
- **Search** across chat and tasks, one inbox, **realtime** updates
- **PWA**: an installable web app with web push notifications
- **Sign-in**: codes by email through your own SMTP server, optional Google OAuth; the first administrator can start without a mail server
- **MCP server**: built in and free, see below
- **Webhooks**, outgoing and incoming, and the **import from Slack and Linear**
- **BYOK AI**: optional, with your own provider key; everything else works without it
- **No telemetry**: by default the server talks only to its own Postgres and your SMTP server. AI, S3 storage, Google sign-in and
  modules hosted by another process (`KOLES_REMOTE`) add connections only when you set them up, and so do webhooks and the import. When you connect an app by OAuth, the
  server may read that app's public description. When a person turns on notifications, their text goes, encrypted, through the push
  service of that person's browser; `KOLES_PUSH=0` switches this off.

Support is community-driven and as is: no SLA, no guaranteed answer or fix, and no free help with installation, servers or migrations.
Security fixes go into the latest release and `main`, without backports.

### The MCP server

Claude, ChatGPT, Cursor or another MCP client connects to `/mcp` on your server over Streamable HTTP.

- **Compact.** At most 11 tools, about 1,500 tokens of context, instead of a tool schema for every operation. The agent looks up an operation
  when it needs one.
- **Complete.** It covers everything a person can do in chat and tasks. Some account and security commands are closed to tokens on purpose.
- **Two ways in**: OAuth 2.1 by the address alone, or a personal token (`koles_pat_…`). Either is one person in one space, with an
  expiry date, revocable at any time.
- **Fail-closed.** An agent gets the rights of the token's owner at most, narrowed by the token's own scopes. What is not allowed
  looks the same as what does not exist. Fields marked restricted are closed to every token.

The details are in [ADR 0023](decisions/0023-mcp-server.md) and [ADR 0024](decisions/0024-mcp-oauth-and-widgets.md) (in Russian).

## Paid: Self-Hosted Pro

For teams that need company-level features, or a commercial license instead of the AGPL. It runs on your infrastructure, like Community,
and is built outside this repository.

Planned features:

- **Audit Log**: a screen for the audit log, export and retention rules. The permission checks and the audit records Community
  already has stay in it.
- **SSO via OIDC and SAML 2.0 (beta)**: sign-in through your identity provider

The first release is Pro 1.0.0: Audit Log, SSO via OIDC and SAML 2.0 (SAML beta). Support terms for Pro are not set yet, so nothing is promised here.

How it is planned to work:

- **Offline license key.** A key signed with Ed25519 that your server checks locally, without a call to us. A server without internet
  access can use it.
- **An expired key does not lock your data.** After 14 days of grace, data made with paid features stays readable and can be exported; it can
  no longer be changed.
- **An expired key does not lock people out.** SSO that is set up keeps signing people in; only its settings are frozen.
- **The number of people in a package is not a lock.** Going over it is shown to the administrator and blocks nobody.
- **Asking about a renewal is opt-in.** With `KOLES_LICENSE_REFRESH=1` a server sends its key, and nothing else, to `license.koles.app` once
  a day. It is off by default, and no answer from there can shorten a license.
- **Payment through Polar**, the merchant of record. Pricing is to be announced.
- **Community does not depend on the key.** Chat, tasks, files, search, the MCP server and sign-in by email code work without one.

The code that verifies a key is in this repository, so anyone can read what it does: [ADR 0025](decisions/0025-license-and-pro-builds.md) (in
Russian). No Community feature asks it anything, and Community does not require a key. The paid features themselves are not here.

## Managed hosting

We do not offer a hosted version, and there is no waitlist. It may come later; there is no date.

## Where the line is

1. If one team needs it to chat and track work on its own server, it is free.
2. Community is never limited by the number of users or by the age of messages.
3. If it exists because of a company's size, regulation or procurement, it may be paid.
4. If it is a service people have to provide, it may be paid.
5. Security fixes for Community code are never paid.
6. We do not plan to move Community features listed above behind a payment.

## License

The code in this repository is `AGPL-3.0-only`. Paid components live outside it under a commercial license.
Contributor terms are not in place yet, so outside code is not merged for now: see [CONTRIBUTING](../CONTRIBUTING.md).
