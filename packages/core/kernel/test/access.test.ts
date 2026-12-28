/** A server outside development: who may register, how many codes are sent, what a failed letter answers, what is switched off. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAuth, createHttp, DEV_EMAIL, DevMailer, Kernel, type AuthOptions } from '../src/index.ts';
import probe from './probe/probe.ts';
import { boot, client, Jar } from './harness.ts';

let sys: Awaited<ReturnType<typeof boot>>;
let web: ReturnType<typeof client>;
const open: Array<() => Promise<unknown>> = [];

beforeAll(async () => {
  sys = await boot('koles_test_access', [probe], { events: false, transcriber: null });
  web = client(sys.k);
});
afterAll(async () => {
  for (const close of open) await close();
  await web?.close();
  await sys?.close();
});

/** A production-like surface over the same database with its own mailbox. */
function server(opts: Partial<AuthOptions> = {}, http: { trustProxy?: boolean } = {}, k = sys.k) {
  const box = new DevMailer();
  const auth = createAuth({ kernel: k, mailer: box, publicUrl: k.publicUrl, secret: 'x'.repeat(40), registration: { mode: 'invite_only', adminEmail: null }, codeLimits: null, ...opts });
  open.push(() => auth.close());
  const { app } = createHttp(k, null, { auth, ai: null, ...http });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => app.request(path, { method: 'POST', headers: { origin: k.publicUrl, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return {
    app,
    box,
    code: (email: string, headers?: Record<string, string>) => post('/api/auth/email-otp/send-verification-otp', { email, type: 'sign-in' }, headers),
    async signIn(email: string) {
      await this.code(email);
      return post('/api/auth/sign-in/email-otp', { email, otp: /code is (\d{6})/.exec(box.inbox(email)[0]?.text ?? '')?.[1] ?? '000000' });
    },
  };
}

describe('registration (KOLES_REGISTRATION_MODE)', () => {
  it('invite-only: a stranger gets the same answer but no letter and no account; an account and an invited address get in', async () => {
    const s = server();
    expect((await (await s.app.request('/v1/auth-config')).json()).registration).toBe('invite_only');
    const [stranger, known] = [await s.code('stranger@elsewhere.test'), await s.code(DEV_EMAIL.alex)];
    expect(stranger.status).toBe(200);
    expect(await stranger.json()).toEqual(await known.json());
    expect(s.box.inbox('stranger@elsewhere.test')).toEqual([]);
    expect((await s.signIn(DEV_EMAIL.alex)).status).toBe(200);
    expect((await s.signIn('stranger@elsewhere.test')).status).not.toBe(200);
    expect((await sys.admin.query(`select 1 from core.account where email = 'stranger@elsewhere.test'`)).rowCount).toBe(0);

    const alex = await web.signIn(DEV_EMAIL.alex);
    expect((await web.json(alex, 'POST', '/v1/commands/core.invite.create', { input: { email: 'invited@elsewhere.test', role: 'member' } }, 'acme')).status).toBe(200);
    expect((await s.signIn('invited@elsewhere.test')).status).toBe(200);
  });

  it('the administrator’s address registers without an invite; open lets anyone', async () => {
    const s = server({ registration: { mode: 'invite_only', adminEmail: 'boss@elsewhere.test' } });
    expect((await s.signIn('Boss@elsewhere.test')).status).toBe(200);
    expect((await server({ registration: { mode: 'open', adminEmail: null } }).signIn('walkin@elsewhere.test')).status).toBe(200);
  });
});

describe('sign-in codes', () => {
  it('per address: over the limit answers 429 with the wait, other addresses are not affected', async () => {
    const s = server({ codeLimits: { perEmail: 2, perIp: 100 } });
    expect([(await s.code(DEV_EMAIL.alex)).status, (await s.code(DEV_EMAIL.alex.toUpperCase())).status]).toEqual([200, 200]);
    const over = await s.code(DEV_EMAIL.alex);
    expect(over.status).toBe(429);
    expect((await over.json()).message).toMatch(/Try again in \d+ min/);
    expect((await s.code(DEV_EMAIL.maria)).status).toBe(200);
  });

  it('per client: the address comes from the proxy only when the proxy is trusted, never from a header of the client’s own', async () => {
    const s = server({ codeLimits: { perEmail: 100, perIp: 2 } }, { trustProxy: true });
    const from = (ip: string, extra = {}) => s.code(DEV_EMAIL.alex, { 'x-forwarded-for': ip, ...extra });
    expect([(await from('203.0.113.1')).status, (await from('9.9.9.9, 203.0.113.1')).status, (await from('203.0.113.1', { 'x-koles-client-ip': '8.8.8.8' })).status]).toEqual([200, 200, 429]);
    expect((await from('203.0.113.2')).status).toBe(200);
  });

  it('a letter that did not leave is an error for the person, not “sent”', async () => {
    const s = server({ mailer: { send: () => Promise.reject(new Error('smtp is down')) } });
    const r = await s.code(DEV_EMAIL.alex);
    expect(r.status).toBe(502);
    expect((await r.json()).message).toMatch(/could not send/);
  });
});

describe('what is off stays off', () => {
  it('/internal/* does not exist without a secret, even with the old default; with one it wants exactly it', async () => {
    const k = new Kernel({ db: sys.db, modules: [probe] });
    for (const secret of [undefined, '', 'dev-internal-secret', 'null'])
      for (const path of ['/internal/manifest', '/internal/commands/core.invite.create'])
        expect((await server({}, {}, k).app.request(path, { method: path.endsWith('manifest') ? 'GET' : 'POST', headers: secret === undefined ? {} : { 'x-koles-internal': secret } })).status).toBe(404);
    const on = server();
    expect((await on.app.request('/internal/manifest', { headers: { 'x-koles-internal': 'wrong' } })).ok).toBe(false);
    expect((await on.app.request('/internal/manifest', { headers: { 'x-koles-internal': 'test-secret' } })).status).toBe(200);
  });

  it('without a key AI answers `ai_disabled`, offers no tools and says so in /v1/me; no placeholder text anywhere', async () => {
    const off = client(sys.k, { ai: null });
    open.push(() => off.close());
    const alex = await off.signIn(DEV_EMAIL.alex, new Jar());
    for (const [path, body] of [
      ['/v1/ai/plan', { text: 'create a task' }],
      ['/v1/ai/ask', { question: 'what is new' }],
      ['/v1/ai/catchup', {}],
      ['/v1/ai/suggest', { text: 'pls call', action: 'rephrase' }],
    ] as const) {
      const r = await off.json(alex, 'POST', path, body, 'acme');
      expect([path, r.status, r.body.error?.code]).toEqual([path, 409, 'ai_disabled']);
    }
    expect((await off.json(alex, 'GET', '/v1/ai/tools', undefined, 'acme')).body).toEqual({ provider: null, model: null, tools: [] });
    expect((await off.json(alex, 'GET', '/v1/me', undefined, 'acme')).body.ai).toEqual({ enabled: false, transcripts: false });
    expect((await off.json(null, 'GET', '/v1/health')).body).toEqual({ ok: true }); // what runs here is nobody's business (ADR 0023)
    expect((await web.json(await web.signIn(DEV_EMAIL.alex), 'GET', '/v1/me', undefined, 'acme')).body.ai).toEqual({ enabled: true, transcripts: false });
  });
});
