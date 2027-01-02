/** Test harness (AI and transcription are the deterministic fakes unless a test passes its own or null): a fresh database per test file, core + the profile's modules installed, dev identity seeded. */
import pg from 'pg';
import { createHttp, Db, dbConfigFromEnv, DevMailer, EventBus, FakeProvider, FakeTranscriber, installCore, installModule, Kernel, seedDev, SPACE_HEADER, type AiLimits, type AiProvider, type BlobStore, type FileLimits, type HttpOptions, type KernelOptions, type ModuleManifest, type RemoteModule, type Transcriber } from '../src/index.ts';

import { expiredLicense } from './license-kit.ts';

// Loaded by path, not as package dependencies: the core package must not depend on any module (principle 3).
const MODULES_DIR = new URL('../../../modules/', import.meta.url);
export const KNOWN: Record<string, () => Promise<{ default: ModuleManifest }>> = {
  tasks: () => import(new URL('tasks/src/server.ts', MODULES_DIR).href),
  messenger: () => import(new URL('messenger/src/server.ts', MODULES_DIR).href),
  docs: () => import(new URL('docs/src/server.ts', MODULES_DIR).href),
};

/** KOLES_MODULES decides the build profile under test (default: every known module). */
export async function profileModules(): Promise<ModuleManifest[]> {
  const names = process.env.KOLES_MODULES ? process.env.KOLES_MODULES.split(',').filter(Boolean) : Object.keys(KNOWN);
  return Promise.all(names.map(async (n) => (await KNOWN[n]!()).default));
}

export async function freshDatabase(name: string) {
  const cfg = dbConfigFromEnv('postgres');
  const c = new pg.Client({ connectionString: cfg.adminUrl });
  await c.connect();
  await c.query(`drop database if exists ${name} with (force)`);
  await c.query(`create database ${name}`);
  await c.end();
  return dbConfigFromEnv(name);
}

export async function boot(dbName: string, modules: ModuleManifest[], opts: { remotes?: RemoteModule[]; seed?: boolean; fresh?: boolean; events?: boolean; blobs?: BlobStore; files?: Partial<FileLimits>; transcriber?: Transcriber | null; kernel?: Pick<KernelOptions, 'license' | 'adminEmail' | 'edition' | 'features'> } = {}) {
  const cfg = opts.fresh === false ? dbConfigFromEnv(dbName) : await freshDatabase(dbName);
  await installCore(cfg.adminUrl, cfg);
  for (const m of modules) await installModule(cfg.adminUrl, m);
  const db = new Db(cfg.appUrl);
  const k = new Kernel({ db, modules, remotes: opts.remotes, internalSecret: 'test-secret', blobs: opts.blobs, files: opts.files, transcriber: opts.transcriber === undefined ? new FakeTranscriber() : opts.transcriber, ...(process.env.KOLES_TEST_LICENSE === 'readonly' && { license: expiredLicense() }), ...opts.kernel });
  let events: EventBus | undefined;
  if (opts.events !== false) {
    events = new EventBus(k, cfg.queueUrl);
    await events.start();
  }
  if (opts.seed !== false) await seedDev(cfg.adminUrl, k);
  const admin = new pg.Client({ connectionString: cfg.adminUrl });
  await admin.connect();
  return {
    cfg,
    k,
    db,
    events,
    admin,
    async close() {
      await events?.stop();
      await db.close();
      await admin.end();
    },
  };
}

export async function until<T>(fn: () => Promise<T | undefined | null | false>, ms = 8000, step = 50): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, step));
  }
}

/**
 * Run commands so that they truly race: each has done its reads before any of them commits. The space's sync counter — the
 * row every write of a space takes last — is held while they start, one after another, each until it waits for a lock (for
 * the counter, or for a row an earlier one holds); then it is let go, and they go on in that order.
 */
export async function together(sys: { cfg: { adminUrl: string }; admin: pg.Client }, tenantId: string, ...commands: Array<() => Promise<unknown>>): Promise<Array<PromiseSettledResult<unknown>>> {
  const gate = new pg.Client({ connectionString: sys.cfg.adminUrl });
  await gate.connect();
  try {
    await gate.query('begin');
    await gate.query(`select 1 from core.tenant_sync where tenant_id = $1 for update`, [tenantId]);
    const all: Array<Promise<PromiseSettledResult<unknown>>> = [];
    for (const c of commands) {
      all.push(Promise.allSettled([c()]).then(([r]) => r));
      await until(async () => (await sys.admin.query(`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)).rows[0].n === all.length, 8000, 5);
    }
    await gate.query('commit');
    return await Promise.all(all);
  } finally {
    await gate.end();
  }
}

/** A browser's cookie jar, enough for Better Auth: set-cookie in, cookie header out; max-age=0 deletes. */
export class Jar {
  private readonly map = new Map<string, string>();
  take(res: Response) {
    for (const line of res.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(';');
      const i = pair!.indexOf('=');
      const name = pair!.slice(0, i).trim();
      const value = pair!.slice(i + 1).trim();
      if (!value || attrs.some((a) => /^\s*max-age=0\s*$/i.test(a))) this.map.delete(name);
      else this.map.set(name, value);
    }
    return res;
  }
  get header() {
    return [...this.map].map(([n, v]) => `${n}=${v}`).join('; ');
  }
  names() {
    return [...this.map.keys()];
  }
}

/** The HTTP surface of a booted kernel plus a signed-in "browser" per call: email → code from the dev mailbox → session. */
export function client(k: Kernel, opts: { now?: () => number; ai?: AiProvider | null; aiLimits?: AiLimits; mcp?: HttpOptions['mcp']; oauth?: HttpOptions['oauth']; demo?: HttpOptions['demo'] } = {}) {
  const http = createHttp(k, null, { dev: true, mcp: opts.mcp, oauth: opts.oauth, demo: opts.demo, now: opts.now, ai: opts.ai === undefined ? new FakeProvider() : opts.ai, aiLimits: opts.aiLimits });
  const origin = k.publicUrl;
  const mailbox = k.mailer as DevMailer;
  const call = async (jar: Jar | null, method: string, path: string, body?: unknown, space?: string, extra: Record<string, string> = {}) => {
    const headers: Record<string, string> = { origin, 'content-type': 'application/json', ...extra };
    if (jar?.header) headers.cookie = jar.header;
    if (space) headers[SPACE_HEADER] = space;
    const res = await http.app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    jar?.take(res);
    return res;
  };
  const codeFor = (email: string) => {
    const m = /code is (\d{6})/.exec(mailbox.inbox(email)[0]?.text ?? '');
    if (!m) throw new Error(`no code in the dev mailbox for ${email}`);
    return m[1]!;
  };
  return {
    http,
    call,
    codeFor,
    mailbox,
    async sendCode(email: string, jar = new Jar()) {
      const r = await call(jar, 'POST', '/api/auth/email-otp/send-verification-otp', { email, type: 'sign-in' });
      if (!r.ok) throw new Error(`send code ${r.status}: ${await r.text()}`);
      return jar;
    },
    /** Sign in on a device (jar); a new jar = a new device. */
    async signIn(email: string, jar = new Jar()) {
      await this.sendCode(email, jar);
      const r = await call(jar, 'POST', '/api/auth/sign-in/email-otp', { email, otp: codeFor(email) });
      if (!r.ok) throw new Error(`sign in ${r.status}: ${await r.text()}`);
      return jar;
    },
    async json(jar: Jar | null, method: string, path: string, body?: unknown, space?: string, extra: Record<string, string> = {}): Promise<{ status: number; body: any }> {
      const r = await call(jar, method, path, body, space, extra);
      return { status: r.status, body: await r.json().catch(() => null) };
    },
    close: () => http.close(),
  };
}
