# Koles

**Team chat + task tracker in one self-hosted server.**

An alternative to running Slack or Teams next to Linear or Jira: one app, one Postgres, one search, on your own machine.
A message can become a task, and both live under the same spaces and permissions.

[![Listed on mcpservers.org](https://mcpservers.org/badge.svg)](https://mcpservers.org/servers/koleshq/koles)

![A message in chat, its task dragged to In review on the board, the task page and the timeline](docs/screenshots/demo.gif)

![Team chat in Koles: channels on the left, a conversation with live task cards, a thread on the right](docs/screenshots/messenger.webp)

## What is inside

- **Chat** — channels, direct messages, threads, mentions, reactions, files
- **Tasks** — projects, cycles, list, board, calendar and timeline views, recurring tasks, quick add
- **Shared** — spaces with roles and guests, search, one inbox, live updates, an installable web app (PWA)
- **AI is optional** — bring your own key, or never see it
- **MCP server** — let Claude, ChatGPT, Cursor or another agent work with your tasks and chat, with your rights and no more. Connect by
  address (OAuth 2.1) or with a personal token; clients that support MCP Apps show boards, tasks and threads as interactive cards
- **No artificial limits** — unlimited users and unlimited message history in the free self-hosted version

**Plan on a board.** Drag cards between columns, filter, group into swimlanes. A blocked task names what it waits for.

![Task board with To do, In progress, In review and Done columns](docs/screenshots/tasks-board.webp)

**Keep the conversation with the work.** A task remembers the message it came from and has its own discussion.

![Task page with a checklist, subtasks, relations and links to chat messages](docs/screenshots/task-detail.webp)

**See the whole plan.** The timeline shows dates, dependencies and milestones.

![Gantt timeline with dependencies, today's line and a launch milestone](docs/screenshots/timeline.webp)

Koles is early software (0.x). Not there yet: push notifications, voice and video calls, native mobile apps. SSO is planned for
Self-Hosted Pro, see [Open core](#open-core).

## Run it

You need Docker with Compose and a mail server: people sign in with a code sent by email.

```sh
git clone https://github.com/koleshq/koles.git && cd koles
cp .env.example .env   # fill in the "required" part
docker compose up -d
```

Open `KOLES_PUBLIC_URL` (http://localhost:8080 by default), sign in with `KOLES_ADMIN_EMAIL` and create the first space.
To try it without a mail server, uncomment the three `mailpit` lines in `.env` and read the letters at http://localhost:8025.

This builds the image on your machine. To skip the build, use the ready image of a release (amd64): set
`KOLES_IMAGE=ghcr.io/koleshq/koles:latest` in `.env`, or the tag of a [release](https://github.com/koleshq/koles/releases), then:

```sh
docker compose pull && docker compose up -d --no-build
```

The app is published on 127.0.0.1 only. For other people, put a reverse proxy with HTTPS in front of it (WebSocket
upgrades must pass), set `KOLES_PUBLIC_URL` to the HTTPS address and `KOLES_TRUST_PROXY=1`.

Back up two volumes: `koles_db` (Postgres) and `koles_files` (uploads), and keep `.env`.
Update: `git pull && docker compose up -d --build`, or `git pull && docker compose pull && docker compose up -d --no-build` with the
ready image; migrations run at start.

Every setting is described in [`.env.example`](.env.example).

### Who may register

`KOLES_REGISTRATION_MODE`:

- `invite_only` (default) — `KOLES_ADMIN_EMAIL`, invited addresses, and mail domains that a team space has opened. Anyone
  else gets the same answer on the sign-in screen but no letter. If `KOLES_ADMIN_EMAIL` is not set (possible only outside
  Docker Compose), the first person to sign in gets the first account.
- `open` — anyone who can receive a code.

Codes are limited to 5 per address and 30 per client IP in 15 minutes, invites to 50 per person and 100 per space in an hour, AI
requests to 20 per person in a minute and 600 per space in an hour. The counters live in the memory of the server process.

### AI: bring your own key

Optional. Without a key Koles works in full, makes no AI requests and shows no AI controls. Set `KOLES_ANTHROPIC_API_KEY` and
restart (`docker compose up -d`) to turn the AI features on: an assistant for tasks and chat, answers with sources, catch-up on
what you missed.

You pay the provider directly. The text of a request and the objects it is about go to the Anthropic API. An AI plan changes
nothing until a person confirms it.

### MCP: connect your agent

Koles is an MCP server at `<KOLES_PUBLIC_URL>/mcp`: an agent can read, create and change what you can, in one space. It needs no AI
key on the server. There are two ways in.

**By address (OAuth).** Give your client `https://koles.example.com/mcp`. It opens Koles, where you sign in, choose one space and what the
application may do. The server needs an https address that the application can reach. In Claude Code:

```sh
claude mcp add --transport http koles https://koles.example.com/mcp
```

then `/mcp` to sign in. Connected applications are listed under **API tokens and MCP**, and disconnecting one stops it at once.

**With a personal token.** In Koles open the profile menu → **API tokens and MCP**, create a token and put it in your environment:

```sh
export KOLES_TOKEN='koles_pat_…'
```

Claude Code:

```sh
claude mcp add --transport http koles https://koles.example.com/mcp --header "Authorization: Bearer $KOLES_TOKEN"
```

Cursor, in `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "koles": {
      "url": "https://koles.example.com/mcp",
      "headers": { "Authorization": "Bearer ${env:KOLES_TOKEN}" }
    }
  }
}
```

Then ask, for example: "What is on me in Koles this week?"

- **One token or connection is one person in one space.** By default it reads and writes; a token lasts 30 days, and
  neither a token nor a connection lasts longer than 90 days unless an owner or admin of the space changes the limit. Deleting
  and administering are separate switches. Guests cannot connect an agent. Revoke a token on the same screen: it stops at once.
- **A few tools cover every module.** `koles_context`, `koles_discover` and `koles_query` read; `koles_execute` and `koles_batch` change;
  `koles_delete` and `koles_admin` appear only when you allow them. The agent looks up commands and their schemas when it needs them, so
  the tools take little of its context.
- **Ready views**: `koles_digest`, `koles_task`, `koles_board` and `koles_thread`. Clients that support MCP Apps draw them as cards you can
  act on; the others get short text. The cards load nothing from outside.
- **What you cannot use is not there.** A module that is off, or closed to your role, is not mentioned, and calling it answers "not found".
  Fields marked restricted are closed to every token, whoever holds it.
- An agent can preview a command and undo its own changes. Text in tasks and messages is written by people: treat an agent that reads it and
  can also write as you would any automation, and give it the fewest rights that do.

Limits are 120 calls and 30 changes per token in a minute, and 6000 calls per space in an hour. `KOLES_MCP=0` switches the server off,
`KOLES_OAUTH=0` leaves personal tokens only.

### Postgres of your own

Set `DATABASE_URL` (or `KOLES_PG_*`) to a **superuser** of a Postgres 17: the server creates its roles and schemas with it.
Requests are served through `koles_app`, a login without superuser rights, under row-level security.

## Develop

Node ≥ 22.18, pnpm (through corepack), Postgres 17 server binaries (found in Homebrew or `/usr/lib/postgresql/17/bin`, else set `PG_BIN`).

```sh
pnpm install
pnpm db start                                  # a private cluster in .local/pg, port 54329
KOLES_DEV=1 KOLES_SEED=1 pnpm dev:server       # http://localhost:4010
pnpm dev:web                                   # http://localhost:5210
```

`KOLES_DEV=1` prints sign-in codes and serves them at `/v1/dev/mail`, so it works only on this machine: the server refuses
to start with it when `NODE_ENV=production` or when `KOLES_PUBLIC_URL` is not a localhost address.

```sh
pnpm build && pnpm typecheck && pnpm lint && pnpm lint:boundaries
pnpm test           # needs the local Postgres
pnpm e2e            # Chrome; starts its own server, web server and database
```

The server runs in Node without a build step, so its sources keep to TypeScript that Node can strip (`erasableSyntaxOnly`).

## Layout

- `apps/server`, `apps/web` — the composition root and the shell
- `packages/core/kernel`, `packages/core/client` — the core
- `packages/modules/*` — modules; none imports another (`pnpm lint:boundaries`)
- `docs/architecture`, `docs/decisions` — principles and decision records (in Russian)

## Open core

Koles has two editions, and both run on your own infrastructure. Everything in this repository is **Self-Hosted Community**: the full
chat and the full task tracker, with **no limit on users, no limit on message history and no license key**. **Self-Hosted Pro** is
developed outside it. It is planned and not on sale yet, so its column is a plan, not an offer.

| | Self-Hosted Community | Self-Hosted Pro (planned) |
|---|---|---|
| Price | $0, unlimited users and history | to be announced, payment through Polar |
| License | AGPL-3.0, no key | commercial, an Ed25519-signed key checked offline on your server |
| Runs on | your server | your server |
| Chat and tasks | everything | everything in Community |
| MCP server: OAuth and personal API tokens | ✓ | ✓ |
| AI | optional, your own key | optional, your own key |
| Telemetry | none | none |
| Audit Log: screen, export, retention | — | planned |
| SSO via OIDC (SAML 2.0 planned for Pro 1.0) | — (sign-in by email code or Google) | planned |
| Support | community, as is | terms not set yet |

The full boundary: [`docs/open-core-model.md`](docs/open-core-model.md).

## Support policy

Self-Hosted Community is free and comes **as is**. Support is community-driven: there is no SLA, no guaranteed answer or fix,
and no free help with installation, servers or migrations. Reproducible bug reports are welcome in the issues.

Security problems go through [`SECURITY.md`](SECURITY.md), not through public issues. Before sending code, read
[`CONTRIBUTING.md`](CONTRIBUTING.md).

## License

[GNU AGPL-3.0](LICENSE) (`AGPL-3.0-only`). You may use, change and share Koles, also at work. If you change it and let other people
use your version over a network, you must offer them the source of that version.
