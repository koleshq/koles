# Koles on Cosmos Cloud

The two files of a Cosmos market app. In the store the folder is `servapps/Koles/` and needs two more things from this repository:
`site/assets/koles-logo-512.png` as `icon.png`, and `site/assets/messenger.png` as `screenshots/1.png`. The icon address in `cosmos-compose.json` is
the one it gets there.

A password of Cosmos has 24 characters and Koles asks for 32, so each secret is two of them. Cosmos's own login is off for the route: Koles has its own,
and MCP clients could not pass a second one. `KOLES_TRUST_PROXY` stays unset until it is checked on a real Cosmos that clients cannot add to
`X-Forwarded-For`: the sign-in limit then counts everybody as one client.

`npm install && npm run validate Koles` in a checkout of `azukaar/cosmos-servapps-official` is the check of the store.
