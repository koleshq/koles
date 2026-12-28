# Contributing

## Bugs and ideas

Issues are open for reproducible bugs and focused proposals. For a bug, give the version or commit, how you run Koles, the steps,
and what you expected. Remove secrets and personal data from logs. For an idea, describe the problem before the solution.

Issues are not a help desk: see the support policy in the [README](README.md#support-policy).
Security problems go through [SECURITY.md](SECURITY.md).

## Code

**Outside code is not merged yet.** Koles is [open core](docs/open-core-model.md), and contributor terms have to be in place
first. Until then, please open an issue rather than a pull request. You are free to fork under the [AGPL-3.0](LICENSE).

## Working on a fork

Setup is in the [README](README.md#develop). Before you call a change done:

```sh
pnpm build && pnpm typecheck && pnpm lint && pnpm lint:boundaries
pnpm test
```

- Modules do not import each other; what they share goes through the core.
- Every write goes through a command, and every read respects permissions.
- A behaviour change comes with a test.
