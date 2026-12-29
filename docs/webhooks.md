# Webhooks

An owner or an admin of a space manages them under the profile menu → **Webhooks**. `KOLES_WEBHOOKS=0` switches both kinds off for the
server. Creating, changing, rotating and deleting are written to the audit log, without secrets and addresses.

## Koles tells other services

Name a public `https` address and choose the events, or take all. The signing secret (`whsec_…`) is shown once. **Send a test** sends
`webhook.ping`.

**Only what every member of the space sees is sent.** An event about a private channel, a direct message or a private project is never
sent and leaves nothing in the log. This is checked when the event happens and again before every attempt.

### The request

A `POST` with JSON:

```json
{
  "id": "5b0c…",
  "type": "core.message.posted",
  "timestamp": "2026-12-29T10:00:00.000Z",
  "space": { "id": "…", "slug": "acme" },
  "actorId": "…",
  "data": { "messageId": "…" },
  "object": { "id": "…", "type": "core.message", "module": "core", "title": "…", "state": "…", "deleted": false, "data": {} }
}
```

`data` holds the event's ids and facts, never a text: the title of a task is in `object`. `object` is what the event is about, as it is when the request is made, without fields marked
restricted; it is `null` when there is no such object. The list of events is on the screen.

| Header | |
|---|---|
| `webhook-id` | the delivery; the same for every attempt and for a manual resend. Keep it to skip repeats |
| `webhook-timestamp` | when this attempt was made, in seconds since 1970 |
| `webhook-signature` | `v1,` and base64 of the signature; there may be several, separated by a space |

Answer with any `2xx` within 10 seconds and do the work afterwards. Events may arrive twice or out of order.

### Check the signature

The scheme is [Standard Webhooks](https://www.standardwebhooks.com), so its libraries work. By hand, in Node:

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

// body: the raw text of the request, before JSON.parse
export function verify(secret, headers, body) {
  const id = headers['webhook-id'];
  const timestamp = Number(headers['webhook-timestamp']);
  if (!id || !Number.isInteger(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > 300) return false; // too old: a replay
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64'); // the bytes, not the text
  const want = createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest();
  return (headers['webhook-signature'] ?? '').split(' ').some((s) => {
    const [version, value] = s.split(',');
    const got = Buffer.from(value ?? '', 'base64');
    return version === 'v1' && got.length === want.length && timingSafeEqual(got, want);
  });
}
```

**New secret** replaces the old one at once: requests are signed with the new one from the next attempt on.

### Retries and the log

Anything but `2xx`, a redirect included, is tried again after 10 s, 1 min, 5 min, 30 min, 2 h, 6 h and 12 h: eight attempts in about 21 hours.
`Retry-After` is respected up to an hour. Koles switches a webhook off after 10 deliveries given up on in a row, after `410 Gone`, or when its
address stops being public.

**Deliveries** shows the last 14 days: the outcome, the status and the contents with every text replaced by its length. No title or message
is kept with a delivery, waiting ones included. The receiver's answer is not read. **Send again** repeats a finished delivery under the same `webhook-id`, with the object as it is now.

### Where it may connect

Only `https` on port 443, to a name whose addresses are all public. Loopback, private, link-local, cloud metadata and other reserved ranges are
refused, in IPv4, IPv6 and IPv4 written inside IPv6. The name is resolved once per attempt and the connection goes to the address
that was checked, so a name that changes its answer gains nothing. Redirects are not followed. A receiver inside your own network
therefore needs a public address.

## Other services write to Koles

Choose a name and a conversation; the address is shown once. It takes the format of
[Slack's incoming webhooks](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/): in a tool that posts to Slack, change the
address.

```sh
curl -H 'content-type: application/json' -d '{"text":"Build *green* <https://ci.example.com/1|log>"}' \
  https://koles.example.com/v1/hooks/koles_hook_…
```

**Whoever has the address can write to that conversation.** The database keeps only its SHA-256. **New address** replaces it, **Revoke** ends it, both at once.

- **Taken**: `text` with Slack's markup; `blocks` of the types header, section, context, divider, image, video, rich_text, markdown and actions
  (buttons that open an address); `attachments`. JSON, or a form with `payload=`.
- **As in Slack**, with `blocks` the `text` is not shown.
- **Not taken**: `channel`, `username`, `icon_emoji` and `thread_ts` (the conversation and the name are the webhook's own), blocks of other types, buttons that call an application.
- A mention in the text notifies nobody.

| Answer | |
|---|---|
| `200 ok` | posted |
| `400 invalid_payload`, `400 no_text` | not JSON; nothing to show |
| `403 invalid_token` | the address is unknown or revoked |
| `404 channel_not_found`, `410 channel_is_archived` | the conversation is gone; it takes no messages |
| `429 rate_limited` | see `Retry-After` |

## Limits

Of one space: 20 outgoing and 50 incoming webhooks, 5000 deliveries in an hour. What is over that is not sent, and the screen says how many. Incoming: 60 messages in a minute per address, 300 per space, 256 KB each.
