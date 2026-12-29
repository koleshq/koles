/** Webhooks (ADR 0027): what is sent and signed, what is not, retries, the log, limits, incoming messages, who may manage them. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { catchupOf, DEV, DEV_EMAIL, FAILURES_MAX, FakeProvider, RETRY_S, verifyWebhook, Webhooks, type ModuleManifest, type PostNet } from '../src/index.ts';
import { loadSources } from '../src/ai/extract.ts';
import { factsOf, redact } from '../src/webhooks/outgoing.ts';
import { boot, client, profileModules, until, type Jar } from './harness.ts';

let sys: Awaited<ReturnType<typeof boot>>;
let web: ReturnType<typeof client>;
let alex: Jar;
let maria: Jar;
let modules: ModuleManifest[];

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: string;
}
const sent: Sent[] = [];
let answer: () => { status: number; retryAfter: string | null } = () => ({ status: 200, retryAfter: null });
let address = '93.184.215.14';
const net: PostNet = {
  lookup: () => Promise.resolve([{ address, family: 4 }]),
  post: (url, _a, headers, body) => {
    sent.push({ url: url.href, headers, body: body.toString() });
    return Promise.resolve(answer());
  },
};
const ok = () => ({ status: 200, retryAfter: null });
const URL_ = 'https://hooks.example.com/services/T000/secret-part-abcd';

beforeAll(async () => {
  modules = await profileModules();
  sys = await boot('koles_test_webhooks', modules, { events: false });
  sys.k.webhooks = new Webhooks(sys.k, { net, limits: { outgoing: 3, incoming: 2 } });
  const { EventBus } = await import('../src/index.ts');
  sys.events = new EventBus(sys.k, sys.cfg.queueUrl);
  await sys.events.start();
  web = client(sys.k);
  [alex, maria] = [await web.signIn(DEV_EMAIL.alex), await web.signIn(DEV_EMAIL.maria)];
});
afterAll(async () => {
  await sys.events?.stop();
  await web.close();
  await sys.close();
});

const api = (method: string, path: string, body?: unknown, jar = alex) => web.json(jar, method, path, body, 'acme');
const post = async (discussionId: string, body: string) => (await api('POST', '/v1/commands/core.message.post', { input: { discussionId, body } })).body.result.id as string;
const discussion = async (audience: string[] | null) => (await api('POST', '/v1/commands/core.discussion.create', { input: { title: 'Talk', audience } })).body.result.id as string;
const hook = async (events: string[] = ['core.message.posted']) => (await api('POST', '/v1/webhooks', { name: 'CI', url: URL_, events })).body as { id: string; secret: string };
const log = async (id: string) => (await api('GET', `/v1/webhooks/${id}/deliveries`)).body.deliveries as Array<{ id: string; event: string; state: string; attempts: number; status: number | null; error: string | null; preview: unknown }>;
const remove = (id: string) => api('DELETE', `/v1/webhooks/${id}`);
/** Each has the outcome of an attempt: `attempts` alone grows when one begins. */
const settled = (id: string, n = 1) => until(async () => { const l = await log(id); return l.length >= n && l.every((d) => d.status !== null || d.error !== null) && l; });

describe('outgoing', () => {
  it('sends a signed event with its object; the log keeps no text; private conversations are never sent', async () => {
    const w = await hook();
    expect(w.secret).toMatch(/^whsec_/);
    sent.length = 0;
    const open = await discussion(null);
    const closed = await discussion([DEV.maria]);
    await post(closed, 'a private word');
    const id = await post(open, 'Ship it today');
    const [d] = await settled(w.id);
    expect(sent).toHaveLength(1);
    const r = sent[0]!;
    expect(r.url).toBe(URL_);
    expect(verifyWebhook(w.secret, r.headers, r.body)).toBe(true);
    expect(verifyWebhook(w.secret, r.headers, `${r.body} `)).toBe(false);
    expect(verifyWebhook(w.secret, r.headers, r.body, new Date(Date.now() + 301_000))).toBe(false);
    const body = JSON.parse(r.body);
    expect(body).toMatchObject({ type: 'core.message.posted', space: { slug: 'acme' }, actorId: DEV.alex, data: { messageId: id }, object: { id, type: 'core.message', data: { body: 'Ship it today' } } });
    expect(d).toMatchObject({ state: 'delivered', status: 200, attempts: 1 });
    expect(r.headers['webhook-id']).toBe(d!.id);
    expect(JSON.stringify(d!.preview)).not.toContain('Ship it');
    expect(d!.preview).toMatchObject({ data: { messageId: id }, object: { data: { body: '[13 characters]' } } });
    expect(await log(w.id)).toHaveLength(1);
    await remove(w.id);
  });

  it('the title of a task is sent with its object and kept nowhere: not in the log, not with the delivery, not in the queue', async (ctx) => {
    ctx.skip(!modules.some((m) => m.name === 'tasks'));
    const w = await hook(['tasks.task.created', 'tasks.task.completed']);
    sent.length = 0;
    const { id: projectId } = (await api('POST', '/v1/commands/tasks.project.create', { input: { name: 'Open work' } })).body.result as { id: string };
    const title = 'Buy the Zanzibar office';
    answer = () => ({ status: 503, retryAfter: null });
    const { id } = (await api('POST', '/v1/commands/tasks.task.create', { input: { title, projectId } })).body.result as { id: string };
    const [d] = await settled(w.id);
    answer = ok;
    const body = JSON.parse(sent[0]!.body);
    expect(body).toMatchObject({ type: 'tasks.task.created', data: { taskId: id, private: false }, object: { id, title } });
    expect(body.data).not.toHaveProperty('title');
    expect(d!.preview).toMatchObject({ data: { taskId: id }, object: { title: `[${title.length} characters]` } });
    const kept = JSON.stringify([
      (await sys.admin.query(`select * from core.webhook_delivery where webhook_id = $1`, [w.id])).rows,
      (await sys.admin.query(`select data from pgboss.job where name like 'core.webhook.%'`)).rows,
    ]);
    expect(kept).toContain(id);
    expect(kept).not.toContain('Zanzibar');
    await remove(w.id);
  });

  it('what is a fact and what is a text', () => {
    const id = DEV.alex;
    expect(factsOf({ taskId: id, title: 'A plan', state: 'open', type: 'two words', private: true, dueOn: '2026-01-02', people: [id, 'Bob'], deep: { note: 'x', n: 1 } })).toEqual({ taskId: id, state: 'open', private: true, dueOn: '2026-01-02', people: [id], deep: { n: 1 } });
    expect(factsOf(null)).toEqual({});
    expect(redact({ type: 'two words', key: 'ENG-1' })).toEqual({ type: '[9 characters]', key: 'ENG-1' });
  });

  it('tries again with backoff, then gives up; redelivery keeps the id; ten failures in a row switch it off', async () => {
    const w = await hook();
    const open = await discussion(null);
    answer = () => ({ status: 503, retryAfter: '120' });
    await post(open, 'one');
    const [first] = await settled(w.id);
    expect(first).toMatchObject({ state: 'pending', status: 503, error: 'it answered 503' });
    const busy = await api('POST', `/v1/webhooks/deliveries/${first!.id}/redeliver`);
    expect([busy.status, (await log(w.id))[0]!.attempts]).toEqual([409, 1]);
    const wait = Number((await sys.admin.query(`select extract(epoch from next_attempt_at - now()) as s from core.webhook_delivery where id = $1`, [first!.id])).rows[0].s);
    expect(wait).toBeGreaterThan(100); // Retry-After wins over the first step of 10 s
    const hooks = sys.k.webhooks!;
    const job = { tenantId: DEV.acme, id: first!.id };
    expect(await hooks.send(job)).toBeNull(); // not its time
    const early = () => sys.admin.query(`update core.webhook_delivery set next_attempt_at = now() where id = $1`, [first!.id]);
    answer = () => ({ status: 500, retryAfter: null });
    for (const s of RETRY_S.slice(1)) {
      await early();
      expect(await hooks.send(job)).toBe(s);
    }
    await early();
    expect(await hooks.send(job)).toBeNull();
    expect((await log(w.id))[0]).toMatchObject({ state: 'failed', attempts: RETRY_S.length + 1 });

    answer = ok;
    sent.length = 0;
    expect((await api('POST', `/v1/webhooks/deliveries/${first!.id}/redeliver`)).status).toBe(200);
    await until(async () => (await log(w.id))[0]!.state === 'delivered');
    expect(sent[0]!.headers['webhook-id']).toBe(first!.id);

    await sys.admin.query(`update core.webhook set failures = $2 where id = $1`, [w.id, FAILURES_MAX - 1]);
    await sys.admin.query(`update core.webhook_delivery set state = 'pending', attempts = $2, next_attempt_at = now() where id = $1`, [first!.id, RETRY_S.length]);
    answer = () => ({ status: 404, retryAfter: null });
    await hooks.send(job);
    expect((await api('GET', '/v1/webhooks')).body.webhooks[0]).toMatchObject({ enabled: false, disabledReason: 'too many deliveries failed in a row' });
    answer = ok;
    await remove(w.id);
  });

  it('410 and an address that became private stop it at once', async () => {
    for (const [set, reason] of [[() => void (answer = () => ({ status: 410, retryAfter: null })), /410/], [() => void (address = '169.254.169.254'), /not a public/]] as const) {
      const w = await hook();
      set();
      const before = sent.length;
      await post(await discussion(null), 'x');
      expect((await settled(w.id))[0]!.state).toBe('failed');
      if (address !== '93.184.215.14') expect(sent.length).toBe(before);
      expect((await api('GET', '/v1/webhooks')).body.webhooks[0].disabledReason).toMatch(reason);
      [answer, address] = [ok, '93.184.215.14'];
      await remove(w.id);
    }
  });

  it('checks once more when it sends: a message deleted meanwhile goes without its text, one made private does not go', async () => {
    const w = await hook();
    const hooks = sys.k.webhooks!;
    answer = () => ({ status: 500, retryAfter: null });
    const open = await discussion(null);
    const id = await post(open, 'regret this');
    const [d] = await settled(w.id);
    await api('POST', '/v1/commands/core.message.delete', { input: { id } });
    answer = ok;
    sent.length = 0;
    await sys.admin.query(`update core.webhook_delivery set next_attempt_at = now() where id = $1`, [d!.id]);
    await hooks.send({ tenantId: DEV.acme, id: d!.id });
    expect(sent[0]!.body).not.toContain('regret');
    await api('POST', '/v1/commands/core.discussion.update', { input: { id: open, audience: [DEV.alex] } });
    await sys.admin.query(`update core.webhook_delivery set state = 'pending', next_attempt_at = now() where id = $1`, [d!.id]);
    await hooks.send({ tenantId: DEV.acme, id: d!.id });
    expect(sent).toHaveLength(1);
    expect((await log(w.id))[0]!.state).toBe('skipped');
    await remove(w.id);
  });

  it('refuses closed addresses, unknown events and a fourth webhook; the hourly limit drops and counts', async () => {
    for (const url of ['http://hooks.example.com/', 'https://localhost/', 'https://10.0.0.1/']) expect((await api('POST', '/v1/webhooks', { name: 'x', url, events: ['*'] })).status, url).toBe(400);
    address = '127.0.0.1';
    expect((await api('POST', '/v1/webhooks', { name: 'x', url: URL_, events: ['*'] })).status).toBe(400);
    address = '93.184.215.14';
    expect((await api('POST', '/v1/webhooks', { name: 'x', url: URL_, events: ['no.such.event'] })).status).toBe(400);
    const made = [await hook(), await hook(), await hook()];
    expect((await api('POST', '/v1/webhooks', { name: 'x', url: URL_, events: ['*'] })).status).toBe(409);
    for (const w of made.slice(1)) await remove(w.id);
    sys.k.webhooks!.limits.perHour = 0;
    await post(await discussion(null), 'too much');
    await until(async () => (await api('GET', '/v1/webhooks')).body.webhooks[0].dropped === 1);
    sys.k.webhooks!.limits.perHour = 5000;
    await remove(made[0]!.id);
  });

  it('only owners and admins, never a token; the audit has neither the secret nor the address', async () => {
    const w = await hook();
    for (const [m, p] of [['GET', '/v1/webhooks'], ['POST', '/v1/webhooks'], ['GET', '/v1/incoming-webhooks'], ['DELETE', `/v1/webhooks/${w.id}`], ['GET', `/v1/webhooks/${w.id}/deliveries`]] as const) expect((await api(m, p, m === 'POST' ? {} : undefined, maria)).status, p).toBe(403);
    expect((await api('POST', '/v1/commands/core.webhook.create', { input: {} })).status).toBe(404);
    const turned = (await api('POST', `/v1/webhooks/${w.id}/secret`)).body.secret as string;
    expect(turned).not.toBe(w.secret);
    expect((await api('GET', '/v1/webhooks')).body.webhooks[0].url).toBe('https://hooks.example.com/…abcd');
    await remove(w.id);
    const rows = (await sys.admin.query(`select command, input::text from core.audit_log where command like 'core.webhook.%'`)).rows as Array<{ command: string; input: string }>;
    expect(new Set(rows.map((r) => r.command))).toEqual(new Set(['core.webhook.create', 'core.webhook.rotate', 'core.webhook.delete', 'core.webhook.redeliver']));
    const logs = JSON.stringify([rows, (await sys.admin.query(`select result from core.command_log`)).rows]);
    for (const s of ['whsec_', 'secret-part']) expect(logs).not.toContain(s);
  });

  it('a private address: refused; taken when the server allows it, and the audit says so; the option taken back switches it off', async () => {
    const were = sys.k.webhooks!;
    address = '192.168.1.20';
    const lan = { name: 'n8n', url: 'http://n8n:5678/webhook/secret-part-n8n', events: ['core.message.posted'] };
    try {
      const no = await api('POST', '/v1/webhooks', lan);
      expect([no.status, no.body.error.message]).toEqual([400, 'this address cannot be used: the address must be a public https address']);

      const allow = (allowPrivate: boolean) => Object.assign(were, { allowPrivate });
      allow(true);
      expect((await api('GET', '/v1/webhooks')).body.allowPrivate).toBe(true);
      const made = await api('POST', '/v1/webhooks', lan);
      expect(made.status).toBe(201);
      const { id } = made.body as { id: string };
      const [row] = (await sys.admin.query(`select input from core.audit_log where command = 'core.webhook.create' order by at desc limit 1`)).rows as Array<{ input: object }>;
      expect(row!.input).toMatchObject({ host: 'n8n:5678', isPrivate: true });
      expect(JSON.stringify(row)).not.toContain('secret-part');
      sent.length = 0;
      await api('POST', `/v1/webhooks/${id}/ping`);
      expect((await settled(id))[0]).toMatchObject({ state: 'delivered', status: 200 });
      expect(sent[0]!.url).toBe(lan.url);

      address = '169.254.169.254';
      expect((await api('POST', '/v1/webhooks', { ...lan, url: 'http://metadata.google.internal/' })).status).toBe(400);
      address = '192.168.1.20';
      allow(false);
      await api('POST', `/v1/webhooks/${id}/ping`);
      const off = await until(async () => (await api('GET', '/v1/webhooks')).body.webhooks.find((w: { id: string; enabled: boolean }) => w.id === id && !w.enabled));
      expect(off.disabledReason).toBe('its address is not a public one');
      expect(sent).toHaveLength(1);
      await remove(id);
    } finally {
      Object.assign(were, { allowPrivate: false });
      address = '93.184.215.14';
    }
  });

  it('a ping; the sweep takes what no queue holds and erases old rows', async () => {
    const w = await hook();
    sent.length = 0;
    await api('POST', `/v1/webhooks/${w.id}/ping`);
    const [d] = await settled(w.id);
    expect(JSON.parse(sent[0]!.body)).toMatchObject({ type: 'webhook.ping', object: null });
    await sys.admin.query(`update core.webhook_delivery set state = 'pending', next_attempt_at = now() - interval '1 hour' where id = $1`, [d!.id]);
    await sys.k.runCoreJob('webhook.sweep');
    await until(async () => sent.length === 2);
    await sys.admin.query(`update core.webhook_delivery set created_at = now() - interval '15 days' where id = $1`, [d!.id]);
    await sys.k.runCoreJob('webhook.sweep');
    expect(await log(w.id)).toHaveLength(0);
    await remove(w.id);
  });
});

const say = (url: string, body: string, type = 'application/json') => web.http.app.request(new URL(url).pathname, { method: 'POST', headers: { 'content-type': type }, body });

describe('incoming', () => {
  it('posts Slack’s payload under its name; form and JSON; stores only the hash; rotate and revoke end the address', async () => {
    const discussionId = await discussion([DEV.maria]);
    const h = (await api('POST', '/v1/incoming-webhooks', { name: 'Deploy bot', discussionId })).body as { id: string; url: string };
    const token = h.url.split('/').at(-1)!;
    expect(token).toMatch(/^koles_hook_/);
    const r = await say(h.url, JSON.stringify({ text: '*Done*: <https://ci.example/1|build 1> <!channel>', username: 'CEO' }));
    expect([r.status, await r.text()]).toEqual([200, 'ok']);
    expect((await say(h.url, `payload=${encodeURIComponent(JSON.stringify({ text: 'short', blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'from a form' } }] }))}`, 'application/x-www-form-urlencoded')).status).toBe(200);
    const rows = (await sys.admin.query(`select e.data from core.message m join core.entity e on e.id = m.id where m.discussion_id = $1 order by m.created_at`, [discussionId])).rows.map((x) => x.data);
    expect(rows[0]).toMatchObject({ body: '**Done**: [build 1](https://ci.example/1) @channel', authorName: 'Deploy bot', source: 'webhook', mentions: [] });
    expect(rows[1].body).toBe('from a form');
    // the AI names it as the screen does
    const told = await catchupOf(sys.k, new FakeProvider(), { tenantId: DEV.acme, actorId: DEV.alex, discussionId });
    expect(told.summary).toContain('Deploy');
    expect(told.summary).not.toContain('Someone');
    const [{ id: said }] = (await sys.admin.query(`select id from core.message where discussion_id = $1 limit 1`, [discussionId])).rows as [{ id: string }];
    expect(await loadSources(sys.k, DEV.acme, DEV.alex, [said])).toMatchObject([{ authorName: 'Deploy bot' }]);
    const all = JSON.stringify([(await sys.admin.query(`select * from core.incoming_hook`)).rows, (await sys.admin.query(`select input, command from core.audit_log`)).rows, (await sys.admin.query(`select result from core.command_log`)).rows]);
    expect(all).not.toContain(token);

    const next = (await api('POST', `/v1/incoming-webhooks/${h.id}/token`)).body.url as string;
    expect(await (await say(h.url, '{"text":"x"}')).text()).toBe('invalid_token');
    expect((await say(next, '{"text":"x"}')).status).toBe(200);
    for (const [body, want] of [['{', 'invalid_payload'], ['[]', 'invalid_payload'], ['{}', 'no_text']] as const) expect(await (await say(next, body)).text()).toBe(want);
    await api('POST', '/v1/commands/core.discussion.update', { input: { id: discussionId, readOnly: true } });
    const closed = await say(next, '{"text":"x"}');
    expect([closed.status, await closed.text()]).toEqual([410, 'channel_is_archived']);
    await api('DELETE', `/v1/incoming-webhooks/${h.id}`);
    expect((await say(next, '{"text":"x"}')).status).toBe(403);
    expect((await sys.admin.query(`select count(*)::int as n from core.audit_log where command like 'core.hook.%' and command <> 'core.hook.post'`)).rows[0].n).toBe(3);
  });

  it('a conversation its maker does not see is not found; the limits hold; nobody else posts this way', async () => {
    const theirs = (await api('POST', '/v1/commands/core.discussion.create', { input: { title: 'Hers', audience: [] } }, maria)).body.result.id as string;
    expect((await api('POST', '/v1/incoming-webhooks', { name: 'x', discussionId: theirs })).status).toBe(404);
    const discussionId = await discussion(null);
    const urls = [];
    for (let i = 0; i < 2; i++) urls.push((await api('POST', '/v1/incoming-webhooks', { name: `h${i}`, discussionId })).body.url as string);
    expect((await api('POST', '/v1/incoming-webhooks', { name: 'x', discussionId })).status).toBe(409);
    let last = 200;
    for (let i = 0; i < 61; i++) last = (await say(urls[0]!, '{"text":"x"}')).status;
    expect(last).toBe(429);
    await expect(sys.k.execute({ tenantId: DEV.acme, actorId: DEV.alex, source: 'ui', command: 'core.hook.post', input: { hookId: discussionId, body: 'x' } })).rejects.toThrow('only an incoming webhook');
    await expect(sys.k.execute({ tenantId: DEV.acme, actorId: DEV.alex, source: 'ui', command: 'core.import.map', input: { source: 'slack:T1', items: [{ externalId: 'x', entityId: discussionId }] } })).rejects.toThrow('only an import');
  });

  it('a second admin does not see the conversation: no new address for them, but they can revoke it', async () => {
    await sys.admin.query(`update core.incoming_hook set revoked_at = now() where revoked_at is null`);
    await sys.admin.query(`update core.membership set role = 'admin' where tenant_id = $1 and account_id = $2`, [DEV.acme, DEV.maria]);
    try {
      const h = (await api('POST', '/v1/incoming-webhooks', { name: 'Deploy bot', discussionId: await discussion([]) })).body as { id: string; url: string };
      expect((await api('GET', '/v1/incoming-webhooks', undefined, maria)).body.hooks).toMatchObject([{ id: h.id, conversation: null }]);
      const no = await api('POST', `/v1/incoming-webhooks/${h.id}/token`, undefined, maria);
      expect([no.status, no.body.url]).toEqual([403, undefined]);
      expect((await say(h.url, '{"text":"x"}')).status).toBe(200); // and the old one goes on
      expect((await api('POST', `/v1/incoming-webhooks/${h.id}/token`)).status).toBe(200);
      expect((await api('DELETE', `/v1/incoming-webhooks/${h.id}`, undefined, maria)).status).toBe(200);
    } finally {
      await sys.admin.query(`update core.membership set role = 'member' where tenant_id = $1 and account_id = $2`, [DEV.acme, DEV.maria]);
    }
  });

  it('wrong addresses from a machine are limited; a right one from the same machine is not', async () => {
    const h = (await api('POST', '/v1/incoming-webhooks', { name: 'CI', discussionId: await discussion(null) })).body as { url: string };
    const wrong = h.url.replace(/.{4}$/, (x) => (x === 'AAAA' ? 'BBBB' : 'AAAA'));
    let last = 0;
    for (let i = 0; i < 31; i++) last = (await say(wrong, '{"text":"x"}')).status;
    expect(last).toBe(429);
    expect((await say(h.url, '{"text":"x"}')).status).toBe(200);
  });
});
