# The public demo

One container that shows Koles to strangers: `KOLES_DEMO=1`, the released image and a Postgres 17 inside it. One click on **Enter demo** gives a
visitor a workspace of their own with a small company in it; everything is wiped every 6 hours and whenever the container starts. Why it is
built this way, and what a visitor can and cannot do: [ADR 0029](../../docs/decisions/0029-demo-mode.md).

> **State.** Live at <https://demo.koles.app> since 1 January 2027, on Render's free plan. A deploy is started by hand, after a release.
> The image is also built and checked in CI with 512 MB of memory.
> It needs a release **newer than v0.6.0**: in v0.6.0 a copied cookie opened a visitor's workspace to somebody else. With an older image the build stops with
> "does not keep the visitors of a demo apart". The image is built from a release and not from this repository, so a change in the code reaches the
> demo with the next release: put its version into `Dockerfile`, then deploy.
> In v0.6.1 a visitor whose address changes with every request (Cloudflare WARP, iCloud Private Relay, some mobile networks) is sent back to the door again and
> again. The release after it keeps the workspace open for most of them; for whom not is said below.

**Never put it on a database or a volume with real data.** It refuses a database that has people in it and a files folder that has files in it, before it
changes anything there, and an ordinary Koles refuses the demo's. The container deletes its own folder (`KOLES_DEMO_DIR`, `/var/lib/koles-demo`) on every start, and
does not start on one that is neither empty nor marked by an earlier demo. Another folder is an absolute path of Latin letters, digits and `. _ - /`, at most 89
characters: it is part of the database's address and of its socket's name.

| File | |
|---|---|
| `Dockerfile` | the released image plus Postgres 17 |
| `start.sh` | makes a new database on every start, then runs both programs and stops them in order |
| `render.yaml` | a Render Blueprint: one free web service |

## What visitors cannot do to each other

Nobody in the demo can write to, see or find another visitor, and there is nothing in it to hand over to one. The server enforces this, and the app hides what is off:

- **A workspace is of one browser, in one place, for a while.** It opens only to the session that entered it, from the address it was entered from, or from another
  address **in the same place with the same `User-Agent`**. A place is an IPv4 /16 or an IPv6 /48 in one country. Cloudflare WARP and iCloud Private Relay, which give
  one person another address for every connection, are one place in each country. Cloudflare names the country: on a server that does not get addresses from it
  (`KOLES_CLIENT_IP_HEADER` is not `cf-connecting-ip`) no country is asked, and relays are like any other network. It closes after an hour without use, or four hours after it was entered, whatever
  comes first. A cookie copied to another place opens nothing. Whoever moves to another place (from Wi-Fi to mobile data, or switches a VPN on), and everybody
  after a restart, is at the door again and gets a new workspace.
- **Only what is listed is there.** `DEMO_ROUTES` and `DEMO_COMMANDS` in [`policy.ts`](../../packages/core/kernel/src/demo/policy.ts) name every address and command a demo answers; the rest is
  refused, also what a later release adds. So there are no files or pictures, invites, guests, share links, other spaces, API tokens, MCP, OAuth, webhooks, push,
  email, AI, import or export. Links in a text are not fetched, and there are no custom emoji in Koles.
- **No answer shows anything of another workspace.** A command may name only what is in its own workspace, and the refusal is the same whether an id
  exists elsewhere or not. A new workspace does not tell when it was filled, which is when somebody else entered.

What remains: **two people in one place who copy a cookie by hand can be in one workspace until it closes**, at most four hours, text only. A place is:

- one address: a home, an office, one VPN server;
- with the same `User-Agent`, which can be copied like the cookie: the same /16 in one country, so up to 65,536 addresses, often neighbours with one
  provider; with IPv6 the same /48, which may be as many homes or phones;
- with the same `User-Agent`: the relays of one country. WARP is free, so **two people in one country who agree on it can both switch it on and share a workspace**.
  They could as well use one VPN server, which no rule about addresses can tell from one person.

A server cannot tell a person whose address changes from two people in one place. The narrower rule of v0.6.1 shut out the first to stop the second, who
already have a way to talk: the one they pass the cookie by. A stranger gets nothing this way, because the cookie is `HttpOnly` and is in no link. The limits of an address
(workspaces an hour, requests, traffic) still count single addresses, so somebody behind a relay has more of them, as before.

And some people still lose their workspace: those whose provider moves them between different /16 networks in the middle of a visit; those whose address changes and whose
`User-Agent` changes too (the desktop view of a page on a phone, the phone view of the developer tools, an update of the browser); and those behind a relay that is not in the list
(`RELAY` in `policy.ts`, from [Apple's list](https://mask-api.icloud.com/egress-ip-ranges.csv), January 2027). They are at the door and get a new one.

All visitors share one machine too: the number of workspaces, the traffic of a day and the processor. Each can notice that others have
used them up or are keeping the server busy, so two people who agreed on it beforehand could signal a few bits that way. No setting of a shared server takes that away.

## Try it on this machine

```
docker build -t koles-demo deploy/demo
docker run --rm -m 512m -p 8080:8080 -e KOLES_PUBLIC_URL=http://localhost:8080 koles-demo
```

## Environment

No variable is secret, and none has to be made by hand. `start.sh` makes the database password and `KOLES_AUTH_SECRET` on every start: the sessions they
sign go with the data.

| Variable | |
|---|---|
| `KOLES_PUBLIC_URL` | The one address visitors open, with `https://`. **Enter demo** works at no other. On Render it may stay empty while you try the onrender.com address |
| `PORT` | `8080` |
| `KOLES_CLIENT_IP_HEADER` | The header in which the platform names the visitor. Render: `cf-connecting-ip`, which its proxy writes itself. A visitor's address gets 10 workspaces an hour and is part of the key to each of them. With `cf-connecting-ip` the country in `cf-ipcountry` is read too, which Render also passes. **Required** when `KOLES_PUBLIC_URL` is `https://`, or `KOLES_TRUST_PROXY=1` behind one proxy of your own; the server does not start without either. With a wrong header all visitors share those 10, and a copied cookie works |
| `KOLES_DEMO_RESET_HOURS` | 1, 2, 3, 4, 6 (default), 8, 12 or 24, counted from midnight UTC |
| `KOLES_DEMO_SPACES` | Workspaces between two resets, 200 by default, about 0.75 MB of database each. When they are gone, visitors are told when to come back: raise it before a launch day |
| `KOLES_DEMO_TRAFFIC_MB` | What the demo may send in a UTC day, 1000 by default, 160 on Render: 5 GB a month in equal parts. One visitor gets a tenth of it, one address a quarter; after all of it the demo is closed until midnight. The first visit of the app takes about 0.5 MB: raise it before a launch day, on a plan with the traffic for it |
| `KOLES_DEMO` | Set to `1` in the image |

The demo does not start with `KOLES_SMTP_HOST`, `KOLES_ADMIN_EMAIL`, `KOLES_GOOGLE_CLIENT_ID`, `KOLES_ANTHROPIC_API_KEY`, `KOLES_LICENSE_KEY`, `KOLES_REMOTE`,
`KOLES_INTERNAL_SECRET` or `KOLES_S3_BUCKET`, nor with `KOLES_REGISTRATION_MODE=open`, a module other than `tasks` and `messenger` in `KOLES_MODULES`, or an
`http://` address that is not this machine's. It says which one it found.

## Render, free plan

1. In the Render dashboard: **New → Blueprint**, this repository, the path `deploy/demo/render.yaml`. Leave `KOLES_PUBLIC_URL` empty.
   **If Render asks for a payment card, stop**: the free plan is documented to need none, but Render says it asks for one in some cases against abuse.
2. Wait for the deploy, open `https://<service>.onrender.com` and click **Enter demo**.
3. In the service: **Settings → Custom Domains → Add**, `demo.koles.app`. Render shows the target of the DNS record.
4. Hand the record below to whoever manages the DNS of `koles.app`.
5. When Render shows the certificate as issued, set `KOLES_PUBLIC_URL` to `https://demo.koles.app` and let the service restart.
6. Check that the limit counts people and not the proxy: enter from two networks, and see that neither gets "Too many new workspaces" after a few clicks
   by others.
7. **Before you show the address to anyone**, check that a visitor cannot write their own address. Eleven visits with eleven made-up ones:

   ```
   for i in $(seq 11); do curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'origin: https://demo.koles.app' \
     -H "cf-connecting-ip: 203.0.113.$i" https://demo.koles.app/v1/demo/enter; done
   ```

   Right: `403` eleven times, Cloudflare's refusal (error 1000). Render's edge answered so on 31 December 2026 at an onrender.com address. Also right: `201` ten times and
   then `429`. **Eleven times `201` means the limits per address do not work, and neither does the tie of a workspace to its network: do not open the demo.**
8. Check that a copied cookie is worth nothing: enter the demo, copy the cookie `__Secure-koles.session_token` from the browser's developer tools, and ask from
   **another** place (a server, a phone's hotspot) under the browser's own name, which `navigator.userAgent` in its console shows. Switch WARP, Private Relay and any VPN off on both
   sides first, or both may be in one place and `200` is right:

   ```
   curl -s -o /dev/null -w '%{http_code}\n' -A '<navigator.userAgent>' -H 'cookie: __Secure-koles.session_token=<the value>' https://demo.koles.app/v1/me
   ```

   Right: `401`. From the network you entered from the same line answers `200`, also when it is entered and asked with WARP on, where the address changes
   in between: ask ten times.

### The DNS record

| Type | Name | Target | Proxy status | TTL |
|---|---|---|---|---|
| `CNAME` | `demo` | `<service>.onrender.com` (for example `koles-demo.onrender.com`; the exact name is on the service's page) | **DNS only** (grey cloud) | Auto |

There must be no `A` or `AAAA` record for `demo`: Render has no IPv6. Keep it on **DNS only** after the certificate too. Behind a second proxy of ours the
address of the visitor has not been checked.

### What to expect of the free plan

- After 15 minutes without a visitor the service sleeps. The next visitor waits while it wakes: about a minute by Render's own words, and then Koles makes
  a database and the first workspace, which takes about 5 seconds of processor time. At 0.1 CPU that is about another minute. This is calculated, not measured on Render.
- Waking up starts with new data, so the demo is often fresher than every 6 hours.
- 750 hours a month are enough for one service that never sleeps. Outgoing traffic is 5 GB a month on the Hobby workspace; without a card Render
  suspends free services for the rest of the month when it is used up. `KOLES_DEMO_TRAFFIC_MB` keeps one person from doing that in minutes. It is counted in memory, so it begins
  again when the service has slept: somebody patient can still use up the month in days. Look at **Metrics → Bandwidth** now and then.
- A demo that could not wipe itself for 5 minutes answers `503` at `/v1/health`, and Render restarts a service that does so for a minute.
- There is no shell. To wipe the demo by hand choose **Manual Deploy → Restart service**.

## Wipe it by hand

```
docker exec <container> kolesctl demo reset --env-file /var/lib/koles-demo/env
```

The server closes its door, wipes everything, fills a new workspace, and the command says when it is done; people inside are sent to the start page. The
command does nothing to a database that is not a demo's.
