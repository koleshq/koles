# Security

## Report a vulnerability

Do not open a public issue. Report it privately in one of two ways:

- **GitHub Private Vulnerability Reporting** (preferred):
  [Security → Report a vulnerability](https://github.com/koleshq/koles/security/advisories/new)
- **Email**: [security@koles.app](mailto:security@koles.app)

Include the version or commit, the steps to reproduce and what an attacker gains. Leave out real user data.

Reports are handled on a best-effort basis, without a guaranteed response time. Please give us a reasonable time to ship a fix
before you publish details. There is no bug bounty.

## Supported versions

Only the latest release and `main` get security fixes. There are no backports.

## In scope

The code in this repository, the Docker image built from it and the default Compose setup: for example, access across spaces, a
bypass of permissions or sign-in, or a leak of files or secrets.

Out of scope: servers with `KOLES_DEV=1`, denial of service by volume, and problems of your own proxy, mail server or host.

Test only on a server that is yours.

## If you run Koles

- Put it behind HTTPS and keep Postgres off the public network.
- Without a mail server, or without `KOLES_ADMIN_EMAIL`, the log of a new server shows the setup link of its first administrator: until it is used, whoever reads the log can use it.
- Keep `.env` private; it holds the session secret and the database password.
- Leave `KOLES_REGISTRATION_MODE=invite_only` unless you want open registration.
- Set `KOLES_TRUST_PROXY=1` only behind your own reverse proxy.
- The address of an incoming webhook is a secret: whoever has it can write to its conversation.
- `KOLES_WEBHOOKS_ALLOW_PRIVATE=1` lets the owners and admins of every space send requests from the server into its private network. It is off by default.
- An import report may hold ids and file names of your old workspace; it is written for your user only. Delete the export when you are done.
- Update regularly, and back up both volumes first.
