# Open-core model

Koles is team chat and a task tracker in one self-hosted server. The Community edition is a complete product for a team that
runs its own server, not a trial: **no user limit, no message-history limit, no license key**. Paid editions add what costs
money to operate and what larger organisations have to ask for.

Pro, Enterprise and Managed Cloud are not on sale yet. What is said about them here is a direction, not a promise of dates or
prices.

## Free: Open (Community)

AGPL-3.0, self-hosted.

- **Unlimited users.** No seat counter and no feature that switches off at some team size.
- **Unlimited history.** Messages, files and tasks stay and stay searchable for as long as your disk holds them.
- **Full chat**: channels, direct messages, threads, mentions, reactions, files, voice messages, decisions
- **Full task tracker**: projects, cycles, list, board, calendar and timeline, recurring tasks, saved views
- **Spaces and permissions**: personal and team spaces, roles, guests, invites, private channels and projects
- **Search** across chat and tasks, one inbox, **realtime** updates
- **PWA**: an installable web app
- **Sign-in**: codes by email through your own SMTP server, optional Google OAuth
- **MCP server**: personal API tokens for your own agents, over every module, with your rights
- **BYOK AI**: optional, with your own provider key; everything else works without it

Support is community-driven and as is, without an SLA.

## Paid: Pro / Enterprise / Managed Cloud

Built and kept outside this repository, under a commercial license.

- **HR Suite**: the whole HR module
- **Managed Cloud**: zero-ops hosting — we run, update and back up the server and look after the domains
- **SSO, SAML and SCIM**
- **Extended audit and compliance**: for example audit export and retention rules. The permission checks and the audit records
  the Community edition already has stay in it.
- **Priority support with an SLA**

## Where the line is

1. If one team needs it to chat and track work on its own server, it is free.
2. Community is never limited by the number of users or by the age of messages.
3. If it exists because of a company's size, regulation or procurement, it may be paid.
4. If it is a service people have to operate, such as hosting or support with an SLA, it is paid.
5. Security fixes for Community code are never paid.
6. We do not plan to move Community features listed above behind a payment.

## License

The code in this repository is `AGPL-3.0-only`. Paid components live outside it under a commercial license.
Contributor terms are not in place yet, so outside code is not merged for now: see [CONTRIBUTING](../CONTRIBUTING.md).
