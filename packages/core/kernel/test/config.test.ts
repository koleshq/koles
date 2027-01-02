/** Start-up checks (config.ts), the database addresses (db.ts), the SMTP mailer against a server on this machine, the rate limit. */
import fs from 'node:fs';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { authEnv, ConfigError, dbConfigFromEnv, newVapidKeys, RateLimit, serverConfig, SmtpMailer, smtpFromEnv, webhooksOf } from '../src/index.ts';

const SECRET = 'a'.repeat(32);
const PROD = { KOLES_PUBLIC_URL: 'https://koles.example.com', KOLES_AUTH_SECRET: SECRET, KOLES_SMTP_HOST: 'smtp.example.com', KOLES_SMTP_FROM: 'Koles <koles@example.com>' };
const passwordOf = (env: Record<string, string>) => decodeURIComponent(new URL(dbConfigFromEnv(undefined, env).adminUrl).password);
const refuses = (env: Record<string, string | undefined>, message: RegExp) => {
  expect(() => serverConfig(env)).toThrow(message);
  expect(() => serverConfig(env)).toThrow(ConfigError);
};

describe('start-up configuration', () => {
  it('production needs a session secret and nothing else — without email the first administrator comes in by a link; tasks and messenger are the default modules', () => {
    expect(serverConfig(PROD)).toMatchObject({ dev: false, modules: ['tasks', 'messenger'], internalSecret: null, host: '0.0.0.0', port: 4010, smtp: { host: 'smtp.example.com', port: 587, secure: false, auth: null } });
    expect(serverConfig({ ...PROD, KOLES_SMTP_HOST: undefined, KOLES_SMTP_FROM: undefined })).toMatchObject({ dev: false, smtp: null });
    refuses({ ...PROD, KOLES_SMTP_FROM: undefined }, /KOLES_SMTP_FROM is required/);
    refuses({ ...PROD, KOLES_AUTH_SECRET: undefined }, /KOLES_AUTH_SECRET is required/);
    refuses({ ...PROD, KOLES_AUTH_SECRET: 'short' }, /at least 32/);
    refuses({ ...PROD, KOLES_AUTH_SECRET: 'koles-dev-only-secret-never-use-in-production-0000' }, /well-known/);
    refuses({ ...PROD, KOLES_PUBLIC_URL: 'https://koles.example.com/app' }, /without a path/);
  });

  it('the address on Render is its own variable until KOLES_PUBLIC_URL is set', () => {
    const render = { ...PROD, KOLES_PUBLIC_URL: '', RENDER_EXTERNAL_URL: 'https://koles.onrender.com' };
    expect(serverConfig(render).publicUrl).toBe('https://koles.onrender.com');
    expect(serverConfig({ ...render, KOLES_PUBLIC_URL: 'https://chat.example.com' }).publicUrl).toBe('https://chat.example.com');
  });

  it('secrets from files: the variable wins unless empty, and a bad file is named without its content', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koles-secrets-'));
    try {
      const put = (name: string, text: string) => {
        fs.writeFileSync(path.join(dir, name), text);
        return path.join(dir, name);
      };
      const auth = { ...PROD, KOLES_AUTH_SECRET: '', KOLES_AUTH_SECRET_FILE: put('auth', `${'f'.repeat(64)}\n`) };
      expect(authEnv(false, auth).secret).toBe('f'.repeat(64));
      expect(authEnv(false, { ...auth, KOLES_AUTH_SECRET: SECRET }).secret).toBe(SECRET);
      refuses({ ...auth, KOLES_AUTH_SECRET_FILE: path.join(dir, 'none') }, /KOLES_AUTH_SECRET_FILE: cannot read .*none \(ENOENT\)/);
      refuses({ ...auth, KOLES_AUTH_SECRET_FILE: put('empty', '\n') }, /KOLES_AUTH_SECRET_FILE: .* is empty/);
      refuses({ ...auth, KOLES_AUTH_SECRET_FILE: put('short', 'hunter2') }, /^(?!.*hunter2).*at least 32/);

      const db = { DATABASE_URL: 'postgres://koles@db:5432/koles', KOLES_PG_PASSWORD_FILE: put('pg', ' p@ss/%x \n') };
      expect(passwordOf(db)).toBe(' p@ss/%x ');
      expect(passwordOf({ KOLES_PG_HOST: 'db', KOLES_PG_PASSWORD_FILE: db.KOLES_PG_PASSWORD_FILE })).toBe(' p@ss/%x ');
      expect(passwordOf({ ...db, KOLES_PG_PASSWORD: 'own' })).toBe('own');
      // an address with a password needs no file
      expect(passwordOf({ DATABASE_URL: 'postgres://koles:in@db/koles', KOLES_PG_PASSWORD_FILE: '/none' })).toBe('in');
      expect(() => dbConfigFromEnv(undefined, { ...db, KOLES_PG_PASSWORD_FILE: '/none' })).toThrow(/KOLES_PG_PASSWORD_FILE: cannot read/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('development mode: this machine only, never with NODE_ENV=production', () => {
    expect(serverConfig({ KOLES_DEV: '1' })).toMatchObject({ dev: true, smtp: null, host: '127.0.0.1', publicUrl: 'http://localhost:5210' });
    for (const url of ['http://127.0.0.1:5210', 'http://[::1]:5210', 'http://koles.localhost:1355']) expect(serverConfig({ KOLES_DEV: '1', KOLES_PUBLIC_URL: url }).dev).toBe(true);
    refuses({ KOLES_DEV: '1', NODE_ENV: 'production' }, /NODE_ENV=production/);
    for (const url of ['https://koles.example.com', 'http://192.168.1.5:5210', 'http://localhost.example.com', 'http://127.0.0.1.example.com']) refuses({ KOLES_DEV: '1', KOLES_PUBLIC_URL: url }, /only on this machine/);
    refuses({ ...PROD, KOLES_SEED: '1' }, /KOLES_SEED/);
    refuses({ ...PROD, KOLES_AI_FAKE: '1' }, /KOLES_AI_FAKE/);
  });

  it('the internal secret: off when unset, the well-known value only in development, required for remote modules', () => {
    expect(serverConfig({ KOLES_DEV: '1' }).internalSecret).toBeNull();
    expect(serverConfig({ KOLES_DEV: '1', KOLES_INTERNAL_SECRET: 'dev-internal-secret' }).internalSecret).toBe('dev-internal-secret');
    refuses({ ...PROD, KOLES_INTERNAL_SECRET: 'dev-internal-secret' }, /well-known/);
    refuses({ ...PROD, KOLES_INTERNAL_SECRET: 'short' }, /at least 16/);
    refuses({ ...PROD, KOLES_REMOTE: 'messenger=http://b:4011' }, /needs KOLES_INTERNAL_SECRET/);
    expect(serverConfig({ ...PROD, KOLES_REMOTE: 'messenger=http://b:4011', KOLES_INTERNAL_SECRET: SECRET })).toMatchObject({ modules: ['tasks'], remotes: { messenger: 'http://b:4011' } });
    expect(serverConfig({ ...PROD, KOLES_MODULES: 'tasks, messenger' }).modules).toEqual(['tasks', 'messenger']);
  });

  it('applications connect by default; a sign-in by password exists only when all of it is asked for', () => {
    expect(serverConfig(PROD)).toMatchObject({ oauth: {}, demo: null });
    expect(serverConfig({ ...PROD, KOLES_OAUTH: '0' }).oauth).toBeNull();
    refuses({ ...PROD, KOLES_OAUTH: 'off' }, /KOLES_OAUTH is 1 or 0/);
    const demo = { ...PROD, KOLES_DEMO_LOGIN: '1', KOLES_DEMO_EMAIL: ' Reviewer@Example.com ', KOLES_DEMO_PASSWORD: 'p'.repeat(16) };
    expect(serverConfig(demo).demo).toEqual({ email: 'reviewer@example.com', password: 'p'.repeat(16) });
    for (const off of [undefined, '', '0']) expect(serverConfig({ ...demo, KOLES_DEMO_LOGIN: off }).demo).toBeNull();
    refuses({ ...demo, KOLES_DEMO_LOGIN: 'yes' }, /KOLES_DEMO_LOGIN is 1 or 0/);
    refuses({ ...demo, KOLES_DEMO_EMAIL: undefined }, /needs KOLES_DEMO_EMAIL/);
    refuses({ ...demo, KOLES_DEMO_PASSWORD: 'p'.repeat(15) }, /at least 16/);
    refuses({ ...demo, KOLES_ADMIN_EMAIL: 'reviewer@example.com' }, /must not be KOLES_ADMIN_EMAIL/);
  });

  it('KOLES_DEMO=1: a demo open to everyone, without a way out of the server and without the settings of a real one', () => {
    const { KOLES_SMTP_HOST: _host, KOLES_SMTP_FROM: _from, ...bare } = PROD;
    const demo = { ...bare, KOLES_DEMO: '1', KOLES_CLIENT_IP_HEADER: 'cf-connecting-ip' };
    expect(serverConfig(demo)).toMatchObject({ modules: ['tasks', 'messenger'], demoMode: { resetHours: 6, spaces: 200, trafficMb: 1000 }, smtp: null, mcp: null, oauth: null, push: null, webhooks: null, demo: null });
    // what is on by default stays off, even when somebody asks for it
    expect(serverConfig({ ...demo, KOLES_MCP: '1', KOLES_OAUTH: '1', KOLES_PUSH: '1', KOLES_WEBHOOKS: '1', KOLES_DEMO_RESET_HOURS: '24', KOLES_DEMO_SPACES: '50', KOLES_DEMO_TRAFFIC_MB: '160', KOLES_REGISTRATION_MODE: 'invite_only' })).toMatchObject({ demoMode: { resetHours: 24, spaces: 50, trafficMb: 160 }, mcp: null, oauth: null, push: null, webhooks: null });
    for (const off of [undefined, '', '0']) expect(serverConfig({ ...PROD, KOLES_DEMO: off })).toMatchObject({ demoMode: null, mcp: expect.anything() });
    refuses({ ...demo, KOLES_DEMO: 'true' }, /KOLES_DEMO is 1 or 0/);
    for (const hours of ['0', '5', '48', 'six']) refuses({ ...demo, KOLES_DEMO_RESET_HOURS: hours }, /KOLES_DEMO_RESET_HOURS/);
    refuses({ ...demo, KOLES_DEMO_SPACES: '0' }, /KOLES_DEMO_SPACES/);
    refuses({ ...demo, KOLES_DEMO_TRAFFIC_MB: '0' }, /KOLES_DEMO_TRAFFIC_MB/);
    refuses({ ...demo, KOLES_REGISTRATION_MODE: 'open' }, /registers nobody: unset KOLES_REGISTRATION_MODE/);
    refuses({ KOLES_DEV: '1', KOLES_DEMO: '1' }, /cannot run with KOLES_DEV=1/);
    refuses({ ...demo, KOLES_DEMO_LOGIN: '1', KOLES_DEMO_EMAIL: 'r@example.com', KOLES_DEMO_PASSWORD: 'p'.repeat(16) }, /unset KOLES_DEMO_LOGIN/);
    refuses({ ...demo, KOLES_MIGRATE: '0' }, /unset KOLES_MIGRATE/);
    // visitors are told apart by their addresses, and a cookie in the open belongs to everybody
    refuses({ ...demo, KOLES_CLIENT_IP_HEADER: undefined }, /must know how the proxy names a visitor/);
    expect(serverConfig({ ...demo, KOLES_CLIENT_IP_HEADER: undefined, KOLES_TRUST_PROXY: '1' }).demoMode).not.toBeNull();
    refuses({ ...demo, KOLES_PUBLIC_URL: 'http://demo.example.com' }, /needs https/);
    expect(serverConfig({ ...demo, KOLES_CLIENT_IP_HEADER: undefined, KOLES_PUBLIC_URL: 'http://localhost:8080' }).demoMode).not.toBeNull();
    // a module nobody has looked at is not in it, named or built in
    refuses({ ...demo, KOLES_MODULES: 'tasks,docs' }, /only the modules tasks and messenger.*through docs/);
    refuses({ ...demo, KOLES_MODULES: 'docs' }, /through docs/);
    refuses({ ...demo, KOLES_MODULES: 'tasks,messenger, docs' }, /through docs/);
    refuses({ ...demo, KOLES_REMOTE: 'docs=http://localhost:4011', KOLES_INTERNAL_SECRET: 's'.repeat(32) }, /KOLES_REMOTE/);
    expect(serverConfig(demo).modules).not.toContain('docs'); // ADR 0030 §9
    expect(serverConfig({ ...demo, KOLES_MODULES: 'tasks' }).modules).toEqual(['tasks']);
    expect(serverConfig(demo, ['crm']).modules).toEqual(['tasks', 'messenger']);
    refuses({ ...PROD, KOLES_DEMO: '1' }, /does not use KOLES_SMTP_HOST/);
    for (const name of ['KOLES_ADMIN_EMAIL', 'KOLES_GOOGLE_CLIENT_ID', 'KOLES_ANTHROPIC_API_KEY', 'KOLES_LICENSE_KEY', 'KOLES_S3_BUCKET']) refuses({ ...demo, [name]: 'me@example.com' }, new RegExp(`does not use ${name}: unset it`));
  });

  it('web push is on by default with keys of its own; given keys must be a pair', () => {
    expect(serverConfig(PROD).push).toEqual({ keys: null });
    expect(serverConfig({ ...PROD, KOLES_PUSH: '0' }).push).toBeNull();
    refuses({ ...PROD, KOLES_PUSH: 'no' }, /KOLES_PUSH is 1 or 0/);
    const [a, b] = [newVapidKeys(), newVapidKeys()];
    expect(serverConfig({ ...PROD, KOLES_VAPID_PUBLIC_KEY: a.publicKey, KOLES_VAPID_PRIVATE_KEY: a.privateKey, KOLES_VAPID_SUBJECT: 'mailto:ops@example.com' }).push).toEqual({ keys: a, subject: 'mailto:ops@example.com' });
    refuses({ ...PROD, KOLES_VAPID_PUBLIC_KEY: a.publicKey }, /go together/);
    refuses({ ...PROD, KOLES_VAPID_PUBLIC_KEY: a.publicKey, KOLES_VAPID_PRIVATE_KEY: b.privateKey }, /does not belong/);
    refuses({ ...PROD, KOLES_VAPID_PUBLIC_KEY: a.publicKey, KOLES_VAPID_PRIVATE_KEY: 'short' }, /32 bytes/);
    refuses({ ...PROD, KOLES_VAPID_SUBJECT: 'ops' }, /KOLES_VAPID_SUBJECT/);
  });

  it('webhooks are on and public only by default; the private network is asked for by name', () => {
    expect([webhooksOf({}), webhooksOf({ KOLES_WEBHOOKS_ALLOW_PRIVATE: '0' })]).toEqual([{ allowPrivate: false }, { allowPrivate: false }]);
    expect(webhooksOf({ KOLES_WEBHOOKS_ALLOW_PRIVATE: '1' })).toEqual({ allowPrivate: true });
    expect(webhooksOf({ KOLES_WEBHOOKS: '0', KOLES_WEBHOOKS_ALLOW_PRIVATE: '1' })).toBeNull();
    expect(() => webhooksOf({ KOLES_WEBHOOKS_ALLOW_PRIVATE: 'true' })).toThrow(/KOLES_WEBHOOKS_ALLOW_PRIVATE is 1 or 0/);
  });

  it('a license is optional: none by default, a bad key does not stop the start, asking about a renewal is off', () => {
    expect(serverConfig(PROD)).toMatchObject({ license: { key: null, refresh: false }, adminEmail: null });
    expect(serverConfig({ ...PROD, KOLES_LICENSE_KEY: ' rubbish ', KOLES_LICENSE_REFRESH: '1', KOLES_ADMIN_EMAIL: 'Boss@Example.com' })).toMatchObject({ license: { key: 'rubbish', refresh: true }, adminEmail: 'boss@example.com' });
    refuses({ ...PROD, KOLES_LICENSE_REFRESH: 'yes' }, /KOLES_LICENSE_REFRESH is 1 or 0/);
    expect(serverConfig(PROD, ['audit']).modules).toEqual(['tasks', 'messenger', 'audit']);
    expect(serverConfig({ ...PROD, KOLES_MODULES: 'tasks' }, ['audit']).modules).toEqual(['tasks']);
  });

  it('registration: invite-only outside development, open in it; limits on codes outside it', () => {
    expect(authEnv(false, PROD)).toMatchObject({ registration: { mode: 'invite_only', adminEmail: null }, codeLimits: { perEmail: 5, perIp: 30 } });
    expect(authEnv(false, { ...PROD, KOLES_REGISTRATION_MODE: 'open', KOLES_ADMIN_EMAIL: 'Boss@Example.com', KOLES_LOGIN_CODES_PER_EMAIL: '2' })).toMatchObject({ registration: { mode: 'open', adminEmail: 'boss@example.com' }, codeLimits: { perEmail: 2 } });
    expect(authEnv(true, {})).toMatchObject({ registration: { mode: 'open', freeFirst: true }, codeLimits: null });
    expect(authEnv(false, PROD).registration).not.toHaveProperty('freeFirst');
    refuses({ ...PROD, KOLES_REGISTRATION_MODE: 'closed' }, /open or invite_only/);
  });
});

const partsOf = (url: string) => {
  const u = new URL(url);
  return { user: u.username, password: decodeURIComponent(u.password), host: u.host, db: u.pathname, query: u.search };
};

describe('database addresses', () => {
  it('nothing set: the local development cluster without passwords', () => {
    expect(dbConfigFromEnv(undefined, {})).toEqual({
      adminUrl: 'postgres://postgres@localhost:54329/koles',
      appUrl: 'postgres://koles_app@localhost:54329/koles',
      queueUrl: 'postgres://koles_queue@localhost:54329/koles',
    });
  });

  it('DATABASE_URL gives all three; the logins get passwords of their own, never the administrator’s', () => {
    const cfg = dbConfigFromEnv(undefined, { DATABASE_URL: 'postgresql://boss:p%40ss@db:5432/main?sslmode=require' });
    expect(partsOf(cfg.adminUrl)).toEqual({ user: 'boss', password: 'p@ss', host: 'db:5432', db: '/main', query: '?sslmode=require' });
    const [app, queue] = [partsOf(cfg.appUrl), partsOf(cfg.queueUrl)];
    expect(app).toMatchObject({ user: 'koles_app', host: 'db:5432', db: '/main', query: '?sslmode=require' });
    expect(queue.user).toBe('koles_queue');
    expect(app.password).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set([app.password, queue.password, 'p@ss']).size).toBe(3);
    expect(dbConfigFromEnv('other', { DATABASE_URL: 'postgres://boss:x@db/main' }).appUrl).toMatch(/@db\/other$/);
  });

  it('parts: any password goes in as it is; explicit addresses and passwords win', () => {
    const cfg = dbConfigFromEnv(undefined, { KOLES_PG_HOST: 'db', KOLES_PG_PORT: '5432', KOLES_PG_USER: 'koles', KOLES_PG_PASSWORD: 'p@ss/w0rd:%x#', KOLES_DB_APP_PASSWORD: 'a/b', KOLES_QUEUE_URL: 'postgres://q:q@elsewhere/q' });
    expect(partsOf(cfg.adminUrl)).toMatchObject({ user: 'koles', password: 'p@ss/w0rd:%x#', host: 'db:5432' });
    expect(partsOf(cfg.appUrl).password).toBe('a/b');
    expect(cfg.queueUrl).toBe('postgres://q:q@elsewhere/q');
  });

  it('an address without a password takes KOLES_PG_PASSWORD, whatever characters it has', () => {
    const url = 'postgres://koles@db:5432/koles';
    expect(partsOf(dbConfigFromEnv(undefined, { DATABASE_URL: url, KOLES_PG_PASSWORD: 'p@ss/w0rd:%x#' }).adminUrl)).toMatchObject({ user: 'koles', password: 'p@ss/w0rd:%x#', host: 'db:5432' });
    expect(partsOf(dbConfigFromEnv(undefined, { DATABASE_URL: url.replace('koles@', 'koles:own@'), KOLES_PG_PASSWORD: 'other' }).adminUrl).password).toBe('own');
  });

  it('an empty DATABASE_URL counts as unset; the parts make the address, with a database name of their own', () => {
    const cfg = dbConfigFromEnv(undefined, { DATABASE_URL: ' ', KOLES_PG_HOST: 'pg', KOLES_PG_PORT: '6000', KOLES_PG_USER: 'ko les', KOLES_PG_PASSWORD: 'ü @/', KOLES_DB_NAME: 'work' });
    expect(cfg.adminUrl).toBe('postgres://ko%20les:%C3%BC%20%40%2F@pg:6000/work');
  });

  it('a broken address is refused without repeating the password in it', () => {
    let message = '';
    try {
      dbConfigFromEnv(undefined, { DATABASE_URL: 'mysql://boss:hunter2@db/main' });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/DATABASE_URL is not a postgres/);
    expect(message).not.toContain('hunter2');
  });
});

describe('SMTP', () => {
  const servers: net.Server[] = [];
  afterEach(() => servers.splice(0).forEach((s) => s.close()));

  /** The least of SMTP a client needs; `refuse` answers RCPT with an error. No STARTTLS on offer. */
  async function smtp(refuse = false) {
    const seen: string[] = [];
    const server = net.createServer((s) => {
      let data = false;
      s.on('error', () => {});
      s.write('220 test ESMTP\r\n');
      s.on('data', (chunk) => {
        for (const line of chunk.toString().split('\r\n')) {
          if (data) {
            seen.push(line);
            if (line === '.') {
              data = false;
              s.write('250 queued\r\n');
            }
            continue;
          }
          if (!line) continue;
          seen.push(line);
          if (/^EHLO/i.test(line)) s.write('250-test\r\n250 AUTH PLAIN LOGIN\r\n');
          else if (/^RCPT/i.test(line) && refuse) s.write('550 no such person\r\n');
          else if (/^DATA/i.test(line)) {
            data = true;
            s.write('354 go on\r\n');
          } else if (/^QUIT/i.test(line)) s.end('221 bye\r\n');
          else s.write('250 ok\r\n');
        }
      });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return { port: String((server.address() as AddressInfo).port), seen };
  }
  const LETTER = { to: 'maria@example.com', subject: 'Your code', text: 'Your code is 123456', html: '<b>123456</b>' };

  it('sends the letter from the configured address', async () => {
    const { port, seen } = await smtp();
    const m = new SmtpMailer(smtpFromEnv({ KOLES_SMTP_HOST: '127.0.0.1', KOLES_SMTP_PORT: port, KOLES_SMTP_FROM: 'Koles <koles@example.com>' })!);
    await m.verify();
    await m.send(LETTER);
    m.close();
    expect(seen).toContain('MAIL FROM:<koles@example.com>');
    expect(seen).toContain('RCPT TO:<maria@example.com>');
    expect(seen.join('\n')).toContain('Your code is 123456');
  });

  it('a refused letter is an error; a password is never sent without TLS', async () => {
    const bad = await smtp(true);
    const conf = { KOLES_SMTP_HOST: '127.0.0.1', KOLES_SMTP_FROM: 'koles@example.com' };
    await expect(new SmtpMailer(smtpFromEnv({ ...conf, KOLES_SMTP_PORT: bad.port })!).send(LETTER)).rejects.toThrow(/550/);
    const plain = await smtp();
    await expect(new SmtpMailer(smtpFromEnv({ ...conf, KOLES_SMTP_PORT: plain.port, KOLES_SMTP_USER: 'u', KOLES_SMTP_PASS: 'hunter2' })!).send(LETTER)).rejects.toThrow(/STARTTLS|TLS/i);
    expect(plain.seen.some((l) => /^AUTH/i.test(l))).toBe(false);
  });

  it('reads the environment: ports by security, both credentials or none', () => {
    const base = { KOLES_SMTP_HOST: 'h', KOLES_SMTP_FROM: 'f@example.com' };
    expect(smtpFromEnv({})).toBeNull();
    expect(smtpFromEnv(base)).toMatchObject({ port: 587, secure: false });
    expect(smtpFromEnv({ ...base, KOLES_SMTP_SECURE: '1' })).toMatchObject({ port: 465, secure: true });
    expect(smtpFromEnv({ ...base, KOLES_SMTP_PORT: '465' })).toMatchObject({ secure: true });
    expect(() => smtpFromEnv({ ...base, KOLES_SMTP_USER: 'u' })).toThrow(/go together/);
    expect(() => smtpFromEnv({ ...base, KOLES_SMTP_SECURE: 'maybe' })).toThrow(/KOLES_SMTP_SECURE/);
  });
});

it('the rate limit is a sliding window per key', () => {
  let now = 0;
  const l = new RateLimit(2, 60_000, () => now);
  expect([l.take('a'), l.take('a'), l.take('b')]).toEqual([0, 0, 0]);
  now = 20_000;
  expect(l.take('a')).toBe(40);
  now = 60_001;
  expect(l.take('a')).toBe(0);
});
