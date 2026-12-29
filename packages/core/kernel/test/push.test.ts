/**
 * Web push (ADR 0026): the encryption against the example of RFC 8291 and a browser's own keys; the server's key pair — made
 * once, kept, or given; subscriptions — whose they are, what ends them, addresses that are refused; delivery — a mention
 * reaches the browser of the mentioned person, encrypted and signed, and stops when the item or the subscription is over.
 * The push service is a stand-in: nothing here reaches the network.
 */
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { areBrowserKeys, DEV, DEV_EMAIL, encryptPush, EventBus, newVapidKeys, Push, PUSH_MAX_BYTES, PUSH_PER_ACCOUNT, storedVapidKeys, type PushJob, type PushMessage } from '../src/index.ts';
import { boot, client, Jar, until } from './harness.ts';

/* ------------------------------------------------------------------ a browser and its push service */

const h = (salt: Buffer, key: Buffer, info: string | Buffer, n: number) => Buffer.from(hkdfSync('sha256', key, salt, Buffer.from(info), n));
const b64 = (s: string) => Buffer.from(s, 'base64url');

function browser(host = 'push.example.net') {
  const pair = createECDH('prime256v1');
  pair.generateKeys();
  const auth = randomBytes(16);
  const endpoint = `https://${host}/send/${randomBytes(12).toString('base64url')}`;
  return {
    endpoint,
    subscription: { endpoint, keys: { p256dh: pair.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } },
    /** RFC 8291, the browser's side, written from the RFC rather than from the code under test. */
    read(body: Buffer): PushMessage {
      const [salt, size, point] = [body.subarray(0, 16), body.readUInt32BE(16), body.subarray(21, 21 + body[20]!)];
      expect(size).toBe(4096);
      const ikm = h(auth, pair.computeSecret(point), Buffer.concat([Buffer.from('WebPush: info\0'), pair.getPublicKey(), point]), 32);
      const d = createDecipheriv('aes-128-gcm', h(salt, ikm, 'Content-Encoding: aes128gcm\0', 16), h(salt, ikm, 'Content-Encoding: nonce\0', 12));
      const sealed = body.subarray(21 + point.length);
      d.setAuthTag(sealed.subarray(-16));
      const plain = Buffer.concat([d.update(sealed.subarray(0, -16)), d.final()]);
      expect(plain.at(-1)).toBe(2);
      return JSON.parse(plain.subarray(0, -1).toString()) as PushMessage;
    },
  };
}

interface Sent {
  url: string;
  address: string;
  headers: Record<string, string>;
  body: Buffer;
}
const sent: Sent[] = [];
const dns = new Map<string, string[]>();
const SILENT = -1;
let answer: (url: string) => number = () => 201;
const net = {
  lookup: (host: string) => {
    const all = dns.get(host) ?? ['93.184.216.34'];
    return Promise.resolve(all.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
  },
  post: (url: URL, address: { address: string }, headers: Record<string, string>, body: Buffer) => {
    const status = answer(url.href);
    if (!status) return Promise.reject(new Error('connection reset'));
    if (status === SILENT) return new Promise<never>(() => {}); // takes the connection and never answers
    sent.push({ url: url.href, address: address.address, headers, body });
    return Promise.resolve({ status, retryAfter: null });
  },
};

let sys: Awaited<ReturnType<typeof boot>>;
let web: ReturnType<typeof client>;
let push: Push;
beforeAll(async () => {
  sys = await boot('koles_test_push', [], { events: false });
  push = sys.k.push = new Push(sys.k, { net });
  web = client(sys.k);
});
afterAll(async () => {
  await web?.close();
  await sys?.close();
});
beforeEach(async () => {
  sent.length = 0;
  dns.clear();
  answer = () => 201;
  await sys.admin.query('delete from core.push_subscriptions');
});

const rows = async () => (await sys.admin.query(`select account_id, endpoint, user_agent, last_used_at from core.push_subscriptions order by created_at`)).rows as Array<{ account_id: string; endpoint: string; user_agent: string | null; last_used_at: Date | null }>;
const subscribe = (jar: Jar, body: unknown, headers: Record<string, string> = {}) => web.json(jar, 'POST', '/v1/push/subscribe', body, undefined, headers);
const run = (actorId: string, command: string, input: unknown) => sys.k.execute({ tenantId: DEV.acme, actorId, source: 'api', command, input }).then((r) => r.result as { id: string });

/** Alex mentions Maria in a discussion of the space; the jobs that made. */
async function mention(body = 'can you look at this today?') {
  const jobs: PushJob[] = [];
  sys.k.onPush = (j) => jobs.push(j);
  const d = await run(DEV.alex, 'core.discussion.create', { title: 'Launch' });
  const m = await run(DEV.alex, 'core.message.post', { discussionId: d.id, body: `@[Maria](${DEV.maria}) ${body}`, mentions: [DEV.maria] });
  return { jobs, discussionId: d.id, messageId: m.id };
}

/* ------------------------------------------------------------------ */

describe('encryption', () => {
  it('the example of RFC 8291, byte for byte', () => {
    const out = encryptPush(
      'When I grow up, I want to be a watermelon',
      { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' },
      { salt: b64('DGv6ra1nlYgDCS1FRnbzlw'), privateKey: b64('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw') },
    );
    expect(out.toString('base64url')).toBe(
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
    );
  });

  it('a full record still fits what push services take; more is refused', () => {
    const { keys } = browser().subscription;
    expect(encryptPush('x'.repeat(PUSH_MAX_BYTES), keys).length).toBeLessThanOrEqual(4096);
    expect(() => encryptPush('x'.repeat(PUSH_MAX_BYTES + 1), keys)).toThrow(/at most/);
  });

  it('keys that are not a point of the curve and 16 bytes are no keys', () => {
    const { keys } = browser().subscription;
    expect(areBrowserKeys(keys)).toBe(true);
    const off = Buffer.from(keys.p256dh, 'base64url');
    off[40]! ^= 1;
    for (const bad of [{ ...keys, auth: 'c2hvcnQ' }, { ...keys, p256dh: off.toString('base64url') }, { ...keys, p256dh: keys.auth }, { ...keys, p256dh: '' }]) expect(areBrowserKeys(bad)).toBe(false);
  });
});

describe('the server’s key pair', () => {
  it('two processes at once make one; it is the same after a restart, and a module cannot read it', async () => {
    await sys.admin.query('delete from core.push_vapid');
    const [a, b] = await Promise.all([storedVapidKeys(sys.k), storedVapidKeys(sys.k)]);
    expect(a).toEqual(b);
    expect(Buffer.from(a.publicKey, 'base64url')).toHaveLength(65);
    expect(Buffer.from(a.privateKey, 'base64url')).toHaveLength(32);
    expect(await new Push(sys.k).publicKey()).toBe(a.publicKey);
    expect((await sys.admin.query(`select count(*)::int as n from core.push_vapid`)).rows[0].n).toBe(1);
    const can = await sys.admin.query(`select has_table_privilege('koles_system', 'core.push_vapid', 'select') as s, has_table_privilege('koles_app', 'core.push_vapid', 'select') as a, has_table_privilege('koles_core', 'core.push_vapid', 'select') as c`);
    expect(can.rows[0]).toEqual({ s: false, a: false, c: true });
  });

  it('a given pair wins and is not stored', async () => {
    await sys.admin.query('delete from core.push_vapid');
    const own = newVapidKeys();
    expect(await new Push(sys.k, { keys: own }).publicKey()).toBe(own.publicKey);
    expect((await sys.admin.query(`select 1 from core.push_vapid`)).rowCount).toBe(0);
  });
});

describe('subscriptions', () => {
  it('needs a sign-in; the key is given to a signed-in browser', async () => {
    for (const [method, path] of [['GET', '/v1/push/vapid-public-key'], ['POST', '/v1/push/subscribe'], ['DELETE', '/v1/push/subscribe']] as const) expect((await web.json(null, method, path, method === 'GET' ? undefined : browser().subscription)).status).toBe(401);
    const jar = await web.signIn(DEV_EMAIL.maria);
    const r = await web.json(jar, 'GET', '/v1/push/vapid-public-key');
    expect(r).toEqual({ status: 200, body: { publicKey: await push.publicKey() } });
  });

  it('on, again, off: one row per browser of a person, removed by that person only', async () => {
    const maria = await web.signIn(DEV_EMAIL.maria);
    const b = browser();
    const first = await subscribe(maria, b.subscription, { 'user-agent': 'Firefox on Linux' });
    expect(first.status).toBe(201);
    expect((await subscribe(maria, b.subscription, { 'user-agent': 'Firefox 2' })).body.id).toBe(first.body.id);
    expect(await rows()).toEqual([{ account_id: DEV.maria, endpoint: b.endpoint, user_agent: 'Firefox 2', last_used_at: null }]);

    const alex = await web.signIn(DEV_EMAIL.alex);
    expect((await web.json(alex, 'DELETE', '/v1/push/subscribe', { endpoint: b.endpoint })).body).toEqual({ removed: false });
    expect(await rows()).toHaveLength(1);
    expect((await web.json(maria, 'DELETE', '/v1/push/subscribe', { endpoint: b.endpoint })).body).toEqual({ removed: true });
    expect(await rows()).toHaveLength(0);
  });

  it('signing out ends it', async () => {
    const jar = await web.signIn(DEV_EMAIL.maria);
    await subscribe(jar, browser().subscription);
    expect(await rows()).toHaveLength(1);
    expect((await web.call(jar, 'POST', '/v1/accounts/sign-out', { accountId: DEV.maria })).status).toBe(200);
    expect(await rows()).toHaveLength(0);
  });

  it(`at most ${PUSH_PER_ACCOUNT} browsers: the oldest gives way`, async () => {
    const jar = await web.signIn(DEV_EMAIL.maria);
    const all = Array.from({ length: PUSH_PER_ACCOUNT + 2 }, () => browser());
    for (const b of all) await subscribe(jar, b.subscription);
    expect((await rows()).map((r) => r.endpoint)).toEqual(all.slice(2).map((b) => b.endpoint));
  });

  it('an address that is not a public https one is refused, by its form or by what its name resolves to', async () => {
    const jar = await web.signIn(DEV_EMAIL.maria);
    const { keys } = browser().subscription;
    dns.set('rebind.example.net', ['10.0.0.5']);
    dns.set('half.example.net', ['93.184.216.34', '127.0.0.1']);
    dns.set('six.example.net', ['::1']);
    dns.set('mapped.example.net', ['::ffff:169.254.169.254']);
    dns.set('nowhere.example.net', []);
    for (const endpoint of [
      'http://push.example.net/x', 'https://127.0.0.1/x', 'https://[::1]/x', 'https://10.1.2.3/x', 'https://169.254.169.254/latest/meta-data', 'https://2130706433/x', 'https://localhost/x', 'https://db/x', 'https://koles.internal/x',
      'https://push.example.net:8443/x', 'https://user:pass@push.example.net/x', 'file:///etc/passwd', 'not an address',
      'https://rebind.example.net/x', 'https://half.example.net/x', 'https://six.example.net/x', 'https://mapped.example.net/x', 'https://nowhere.example.net/x',
    ]) {
      const r = await subscribe(jar, { endpoint, keys });
      expect([endpoint, r.status, r.body.error?.code]).toEqual([endpoint, 400, 'bad_input']);
    }
    expect((await subscribe(jar, { endpoint: browser().endpoint, keys: { ...keys, auth: 'AAAA' } })).status).toBe(400);
    expect(await rows()).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });
});

describe('delivery', () => {
  it('a mention reaches the mentioned person’s browser: encrypted for it, signed by this server', async () => {
    const b = browser();
    await subscribe(await web.signIn(DEV_EMAIL.maria), b.subscription);
    await subscribe(await web.signIn(DEV_EMAIL.alex), browser().subscription); // the author hears nothing
    const { jobs } = await mention();
    expect(jobs).toHaveLength(1);
    expect(await push.deliver(jobs[0]!)).toEqual([]);

    expect(sent.map((s) => s.url)).toEqual([b.endpoint]);
    const [s] = sent as [Sent];
    const message = b.read(s.body);
    expect(message).toEqual({ title: expect.stringMatching(/ mentioned you$/), body: expect.stringMatching(/^Launch\n.*can you look at this today\?$/), tag: jobs[0]!.items[0], url: '/acme/inbox' });
    expect(s.body.toString('latin1')).not.toContain('Launch');
    expect(s.headers).toMatchObject({ 'content-encoding': 'aes128gcm', ttl: '86400', topic: jobs[0]!.items[0]!.replaceAll('-', '') });

    const [, jwt, key] = /^vapid t=([^,]+), k=(.+)$/.exec(s.headers.authorization!)!;
    const point = Buffer.from(key!, 'base64url');
    const [head, claims, signature] = jwt!.split('.');
    const publicKey = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') } });
    expect(verify('sha256', Buffer.from(`${head}.${claims}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature!, 'base64url'))).toBe(true);
    const said = JSON.parse(Buffer.from(claims!, 'base64url').toString()) as { aud: string; exp: number; sub: string };
    expect(said.aud).toBe('https://push.example.net');
    expect(said.exp - Date.now() / 1000).toBeLessThanOrEqual(24 * 3600);
    expect(said.sub).toMatch(/^https:/);
    expect((await rows()).find((r) => r.account_id === DEV.maria)!.last_used_at).toBeInstanceOf(Date);
  });

  it('a browser that has to confirm who it is hears that something came, not what; without a mail server nobody is asked', async () => {
    const [old, fresh] = [browser(), browser()];
    await subscribe(await web.signIn(DEV_EMAIL.maria), old.subscription);
    await sys.admin.query(`update core.session set verified_at = now() - interval '8 days' where account_id = $1`, [DEV.maria]);
    await subscribe(await web.signIn(DEV_EMAIL.maria), fresh.subscription);
    const { jobs } = await mention();
    const read = (b: typeof old) => b.read(sent.find((s) => s.url === b.endpoint)!.body);
    await new Push(sys.k, { net, mail: true }).deliver(jobs[0]!);
    expect(read(fresh).body).toContain('can you look at this today?');
    expect(read(old)).toEqual({ title: 'Something new in Koles', body: 'Open Koles and confirm it is you to read it.', tag: jobs[0]!.items[0], url: '/acme/inbox' });
    sent.length = 0;
    await push.deliver(jobs[0]!);
    expect(read(old).body).toContain('can you look at this today?');
  });

  it('nothing is sent about an item that is handled, or whose message is gone', async () => {
    await subscribe(await web.signIn(DEV_EMAIL.maria), browser().subscription);
    const handled = await mention();
    await run(DEV.maria, 'core.inbox.done', { id: handled.jobs[0]!.items[0] });
    await push.deliver(handled.jobs[0]!);
    const gone = await mention();
    await run(DEV.alex, 'core.message.delete', { id: gone.messageId });
    await push.deliver(gone.jobs[0]!);
    expect(sent).toHaveLength(0);
  });

  it('a command that fails pushes nothing', async () => {
    const jobs: PushJob[] = [];
    sys.k.onPush = (j) => jobs.push(j);
    const d = await run(DEV.alex, 'core.discussion.create', { title: 'Rolled back' });
    const steps = [
      { command: 'core.message.post', input: { discussionId: d.id, body: `@[Maria](${DEV.maria}) hi`, mentions: [DEV.maria] } },
      { command: 'core.message.delete', input: { id: DEV.acme } },
    ];
    await expect(sys.k.executeBatch({ tenantId: DEV.acme, actorId: DEV.alex, source: 'api', steps })).rejects.toThrow();
    expect(jobs).toEqual([]);
  });

  it('410: the subscription goes; 500 and no answer: that browser alone again, a few times; 400: not again', async () => {
    const jar = await web.signIn(DEV_EMAIL.maria);
    const [ok, gone, down, silent, bad] = [browser('ok.example.net'), browser('gone.example.net'), browser('down.example.net'), browser('silent.example.net'), browser('bad.example.net')] as const;
    for (const b of [ok, gone, down, silent, bad]) await subscribe(jar, b.subscription);
    answer = (url) => (url === gone.endpoint ? 410 : url === down.endpoint ? 503 : url === silent.endpoint ? 0 : url === bad.endpoint ? 400 : 201);
    const { jobs } = await mention();
    let again = await push.deliver(jobs[0]!);
    expect(again).toMatchObject([{ items: jobs[0]!.items, attempt: 2, to: [expect.any(String), expect.any(String)] }]);
    expect((await rows()).map((r) => r.endpoint)).not.toContain(gone.endpoint);

    sent.length = 0;
    for (const attempt of [3, 4]) {
      again = await push.deliver(again[0]!);
      expect(again).toMatchObject([{ attempt }]);
    }
    expect(await push.deliver(again[0]!)).toEqual([]); // given up
    expect(new Set(sent.map((s) => s.url))).toEqual(new Set([down.endpoint]));
  });

  it('a name that moved inside the network since is not followed; the connection goes to the checked address', async () => {
    await subscribe(await web.signIn(DEV_EMAIL.maria), browser('moving.example.net').subscription);
    const { jobs } = await mention();
    await push.deliver(jobs[0]!);
    expect(sent.map((s) => s.address)).toEqual(['93.184.216.34']);
    sent.length = 0;
    dns.set('moving.example.net', ['192.168.1.10']);
    expect(await push.deliver(jobs[0]!)).toEqual([]);
    expect(sent).toHaveLength(0);
  });

  it('what waited while nothing ran is sent at once, not one per poll', async () => {
    const [alex, maria] = [browser(), browser()];
    await subscribe(await web.signIn(DEV_EMAIL.alex), alex.subscription);
    await subscribe(await web.signIn(DEV_EMAIL.maria), maria.subscription);
    const queue = new EventBus(sys.k, sys.cfg.queueUrl);
    await queue.start({ consume: false });
    const d = await run(DEV.alex, 'core.discussion.create', { title: 'Backlog' });
    for (let i = 0; i < 12; i++) await run(DEV.maria, 'core.message.post', { discussionId: d.id, body: `@[Alex](${DEV.alex}) ${i}`, mentions: [DEV.alex] });
    await run(DEV.alex, 'core.message.post', { discussionId: d.id, body: `@[Maria](${DEV.maria}) last in line`, mentions: [DEV.maria] });
    await queue.stop();
    expect(sent).toHaveLength(0);
    const bus = new EventBus(sys.k, sys.cfg.queueUrl);
    await bus.start();
    try {
      const at = Date.now();
      await until(async () => sent.length === 13, 15_000);
      expect(Date.now() - at).toBeLessThan(4500);
      expect(sent.filter((s) => s.url === maria.endpoint)).toHaveLength(1);
    } finally {
      await bus.stop();
    }
  });

  it('a push service that never answers holds up its own person only', async () => {
    const [slow, b] = [browser('slow.example.net'), browser()];
    await subscribe(await web.signIn(DEV_EMAIL.alex), slow.subscription);
    await subscribe(await web.signIn(DEV_EMAIL.maria), b.subscription);
    answer = (url) => (url === slow.endpoint ? SILENT : 201);
    const bus = new EventBus(sys.k, sys.cfg.queueUrl);
    await bus.start();
    try {
      const d = await run(DEV.alex, 'core.discussion.create', { title: 'Side by side' });
      // Alex is mentioned more often than there are workers, and first
      for (let i = 0; i < 12; i++) await run(DEV.maria, 'core.message.post', { discussionId: d.id, body: `@[Alex](${DEV.alex}) ${i}`, mentions: [DEV.alex] });
      const at = Date.now();
      await run(DEV.alex, 'core.message.post', { discussionId: d.id, body: `@[Maria](${DEV.maria}) you are not held up`, mentions: [DEV.maria] });
      await until(async () => sent.some((s) => s.url === b.endpoint), 15_000);
      // twelve answers waited for in a row would be a minute; one is 5 s
      expect(Date.now() - at).toBeLessThan(4500);
    } finally {
      await bus.stop();
    }
  });

  it('through the queue: a mention arrives by itself', async () => {
    const b = browser();
    await subscribe(await web.signIn(DEV_EMAIL.maria), b.subscription);
    const bus = new EventBus(sys.k, sys.cfg.queueUrl);
    await bus.start();
    try {
      const d = await run(DEV.alex, 'core.discussion.create', { title: 'Queue' });
      await run(DEV.alex, 'core.message.post', { discussionId: d.id, body: `@[Maria](${DEV.maria}) hello`, mentions: [DEV.maria] });
      await until(async () => sent.length > 0, 15_000);
      expect(b.read(sent[0]!.body).body).toContain('hello');
    } finally {
      await bus.stop();
    }
  });
});
