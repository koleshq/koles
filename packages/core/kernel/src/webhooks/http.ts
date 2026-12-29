/**
 * Endpoints of webhooks (ADR 0027).
 *   GET|POST /v1/webhooks   PATCH|DELETE /v1/webhooks/:id   POST /v1/webhooks/:id/secret|ping
 *   GET  /v1/webhooks/:id/deliveries?before=   POST /v1/webhooks/deliveries/:id/redeliver
 *   GET|POST /v1/incoming-webhooks   DELETE /v1/incoming-webhooks/:id   POST /v1/incoming-webhooks/:id/token
 *   POST /v1/hooks/:token   (another service; the address is its only right)
 * All but the last are for the space's owners and admins, in a session: an API token never manages webhooks.
 */
import { randomUUID } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { Session } from '../http.ts';
import { KolesError, type Kernel } from '../kernel.ts';
import { RateLimit } from '../rate-limit.ts';
import { HOOK_RATE, HookRefused, hookHash, hookOf, hookPath, HookRequest, listHooks, newHookToken, payloadOf, receive } from './incoming.ts';
import { listDeliveries, listWebhooks, WebhookChange, webhookEvents, WebhookRequest, type Webhooks } from './outgoing.ts';
import { newWebhookSecret } from './sign.ts';

type App = Hono<{ Variables: { session: Session; account: { id: string; email: string; emailVerified: boolean } } }>;
type Middleware = (c: Context, next: () => Promise<void>) => Promise<void>;

export interface WebhookHttp {
  now: () => number;
  clientIp: (c: Context) => string | null;
  authed: Middleware;
}

const read = async <T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> => {
  const r = schema.safeParse(await c.req.json().catch(() => ({})));
  if (!r.success) throw new KolesError('bad_input', 'invalid request body', z.treeifyError(r.error));
  return r.data;
};

const once = (c: Context, body: Record<string, unknown>, status: 200 | 201) => {
  c.header('cache-control', 'no-store');
  return c.json(body, status);
};

export function mountWebhooks(app: App, k: Kernel, webhooks: Webhooks, o: WebhookHttp) {
  const managers: Middleware = (c, next) =>
    o.authed(c, async () => {
      const { role } = c.get('session') as Session;
      if (role !== 'owner' && role !== 'admin') throw new KolesError('forbidden', 'only an owner or admin may do this');
      await next();
    });
  for (const p of ['/v1/webhooks', '/v1/webhooks/*', '/v1/incoming-webhooks', '/v1/incoming-webhooks/*']) app.use(p, managers);

  const run = async (c: Context, command: string, input: unknown) => {
    const s = c.get('session') as Session;
    return (await k.execute({ tenantId: s.tenantId, actorId: s.accountId, source: 'ui', command, input })).result as { id: string };
  };

  /** Checks an address a person entered; for the audit — whether it leads into a private network. */
  const privately = async (url: string) => ((await webhooks.check(url)).isPrivate ? { isPrivate: true } : {});

  app.get('/v1/webhooks', async (c) => {
    const s = c.get('session');
    return c.json({ webhooks: await listWebhooks(k, s.tenantId, s.accountId), events: webhookEvents(k), allowPrivate: webhooks.allowPrivate });
  });
  app.post('/v1/webhooks', async (c) => {
    const input = await read(c, WebhookRequest);
    const marks = await privately(input.url);
    const secret = newWebhookSecret();
    return once(c, { ...(await run(c, 'core.webhook.create', { ...input, ...marks, id: randomUUID(), secret })), secret }, 201);
  });
  app.patch('/v1/webhooks/:id', async (c) => {
    const input = await read(c, WebhookChange);
    const marks = input.url === undefined ? {} : await privately(input.url);
    return c.json(await run(c, 'core.webhook.update', { ...input, ...marks, id: c.req.param('id') }));
  });
  app.delete('/v1/webhooks/:id', async (c) => c.json(await run(c, 'core.webhook.delete', { id: c.req.param('id') })));
  app.post('/v1/webhooks/:id/secret', async (c) => {
    const secret = newWebhookSecret();
    return once(c, { ...(await run(c, 'core.webhook.rotate', { id: c.req.param('id'), secret })), secret }, 200);
  });
  app.post('/v1/webhooks/:id/ping', async (c) => c.json(await run(c, 'core.webhook.ping', { id: c.req.param('id') }), 201));
  app.get('/v1/webhooks/:id/deliveries', async (c) => {
    const s = c.get('session');
    return c.json(await listDeliveries(k, s.tenantId, s.accountId, c.req.param('id'), c.req.query('before')));
  });
  app.post('/v1/webhooks/deliveries/:id/redeliver', async (c) => c.json(await run(c, 'core.webhook.redeliver', { id: c.req.param('id') })));

  app.get('/v1/incoming-webhooks', async (c) => {
    const s = c.get('session');
    return c.json({ hooks: await listHooks(k, s.tenantId, s.accountId) });
  });
  // the bus writes its input down, so it gets the hash alone; the address is said once
  const fresh = () => {
    const token = newHookToken();
    return { url: `${k.publicUrl}${hookPath(token)}`, secret: { hash: hookHash(token), hint: token.slice(-4) } };
  };
  app.post('/v1/incoming-webhooks', async (c) => {
    const input = await read(c, HookRequest);
    const { url, secret } = fresh();
    return once(c, { ...(await run(c, 'core.hook.create', { ...input, ...secret, id: randomUUID() })), url }, 201);
  });
  app.post('/v1/incoming-webhooks/:id/token', async (c) => {
    const { url, secret } = fresh();
    return once(c, { ...(await run(c, 'core.hook.rotate', { id: c.req.param('id'), ...secret })), url }, 200);
  });
  app.delete('/v1/incoming-webhooks/:id', async (c) => c.json(await run(c, 'core.hook.revoke', { id: c.req.param('id') })));

  const perHook = new RateLimit(HOOK_RATE.perHook, 60_000, o.now);
  const perSpace = new RateLimit(HOOK_RATE.perSpace, 60_000, o.now);
  const strangers = new RateLimit(30, 60_000, o.now);
  app.post('/v1/hooks/:token', async (c) => {
    const ip = o.clientIp(c) ?? 'unknown';
    const limited = (wait: number) => {
      c.header('retry-after', String(wait));
      return c.text('rate_limited', 429);
    };
    // the address first: wrong ones from the same machine, or through the same proxy, must not silence a right one
    const hook = await hookOf(k, c.req.param('token'));
    if (!hook) {
      if (strangers.full(ip)) return limited(60);
      strangers.take(ip);
      return c.text('invalid_token', 403);
    }
    const wait = perHook.take(hook.id) || perSpace.take(hook.tenantId);
    if (wait) return limited(wait);
    try {
      await receive(k, hook, payloadOf(c.req.header('content-type'), await c.req.text()));
      return c.text('ok');
    } catch (e) {
      if (e instanceof HookRefused) return c.text(e.message, e.status);
      throw e;
    }
  });
}
