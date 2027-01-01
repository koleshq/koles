/**
 * The templates of `deploy/` and of kolesctl: they are files of their platforms' formats, start one pinned release, give the
 * server what it needs under the same names everywhere, and never reach for the Docker socket. Not that a platform accepts
 * them: that takes the platform.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { parse as toml } from 'smol-toml';
import { afterAll, describe, expect, it } from 'vitest';
import { parse as yaml } from 'yaml';
import { serverConfig } from '@koles/core/config';
import { dbConfigFromEnv } from '@koles/core/db';
import { smtpFromEnv } from '@koles/core/mailer';
import { cloudInit } from '../../../deploy/cloud/embed.ts';
import { VERSION } from '../src/version.ts';

const root = path.resolve(import.meta.dirname, '../../..');
const deploy = path.join(root, 'deploy');
const read = (f: string) => fs.readFileSync(path.join(deploy, f), 'utf8');
const all = (fs.readdirSync(deploy, { recursive: true }) as string[]).filter((f) => fs.statSync(path.join(deploy, f)).isFile());

type Service = { image?: string; env_file?: unknown; command?: unknown; entrypoint?: unknown; environment?: string[] | Record<string, string>; volumes?: unknown[]; ports?: unknown[]; container_name?: string; networks?: unknown; healthcheck?: { test: string[] }; build?: unknown };
const composeOf = (text: string) => yaml(text) as { services: Record<string, Service>; volumes?: Record<string, unknown>; 'x-casaos'?: Record<string, unknown> };
/** KEY=value lists and maps alike. */
const envOf = (s: Service): Record<string, string> =>
  Object.fromEntries(Array.isArray(s.environment) ? s.environment.map((e) => [e.split('=')[0]!, e.slice(e.indexOf('=') + 1)]) : Object.entries(s.environment ?? {}).map(([k, v]) => [k, v]));

const COMPOSE: Array<[string, string, string]> = [
  ...['coolify', 'dokploy', 'portainer', 'casaos', 'truenas', 'elestio', 'cloud'].map((p): [string, string, string] => [p, read(`${p}/docker-compose.yml`), 'koles']),
  ['umbrel', read('umbrel/docker-compose.yml'), 'server'],
  ['kolesctl', fs.readFileSync(path.join(root, 'packages/cli/templates/docker-compose.yml'), 'utf8'), 'koles'],
];

describe('every template', () => {
  it('is well formed', () => {
    for (const f of all) {
      const parsed: unknown = f.endsWith('.json') ? JSON.parse(read(f)) : /\.ya?ml$/.test(f) ? yaml(read(f)) : f.endsWith('.toml') ? toml(read(f)) : {};
      expect(parsed, f).toBeTypeOf('object');
    }
    for (const p of fs.readdirSync(deploy).filter((d) => !d.includes('.'))) expect(read('README.md'), p).toContain(`(${p}/`);
  });

  it('names one release, never a moving tag, and stays away from the Docker socket', () => {
    for (const f of all.filter((x) => !x.endsWith('.svg'))) {
      expect(read(f), f).not.toMatch(/docker\.sock|privileged:|network_mode:/);
      expect(read(f).match(/koleshq\/koles:(?!v\d|\$\{KOLES_VERSION:-v\d|\$\$cap_koles_version|vX)\S*/g), f).toBeNull();
    }
    for (const f of all.filter((x) => /\.(ya?ml|toml|json|xml|hcl)$|Dockerfile$/.test(x))) for (const v of read(f).match(/(?<![\w.])v\d+\.\d+\.\d+(?![\w.])/g) ?? []) expect([f, v]).toEqual([f, VERSION]);
  });
});

describe.each(COMPOSE)('Compose: %s', (name, text, app) => {
  const { services, volumes } = composeOf(text);
  const env = envOf(services[app]!);

  it('starts the pinned release and an exact Postgres 17, each with its data in a volume', () => {
    expect(services[app]!.image).toMatch(name === 'kolesctl' ? /^ghcr\.io\/koleshq\/koles:\$\{KOLES_VERSION:\?/ : new RegExp(`^ghcr\\.io/koleshq/koles:(\\$\\{KOLES_VERSION:-)?${VERSION.replaceAll('.', '\\.')}\\}?${name === 'umbrel' ? '(@sha256:[0-9a-f]{64})?' : ''}$`)); // Umbrel: pinned after the release
    expect(services.db!.image).toMatch(/^postgres:17\.\d+(@sha256:[0-9a-f]{64})?$/);
    expect(JSON.stringify(services[app]!.volumes)).toMatch(/\/data"/);
    expect(JSON.stringify(services.db!.volumes)).toContain('/var/lib/postgresql/data');
    expect(services.db!.healthcheck!.test[1]).toContain('pg_isready');
    expect(services.db!.ports).toBeUndefined();
    const named = Object.values(services).flatMap((s) => s.volumes ?? []).flatMap((v) => (typeof v === 'string' && /^[\w-]+:/.test(v) ? [v.split(':')[0]!] : []));
    expect(Object.keys(volumes ?? {}).toSorted()).toEqual([...new Set(named)].toSorted()); // Compose refuses a volume that is not declared
    for (const s of Object.values(services)) expect([s.build, s.container_name, s.networks]).toEqual([undefined, undefined, undefined]);
  });

  it('gives the server the common settings, and no secret of its own', () => {
    expect(env.DATABASE_URL).toMatch(/^postgres:\/\/koles@\w+:5432\/koles$/);
    for (const k of ['KOLES_AUTH_SECRET', 'KOLES_PUBLIC_URL']) expect(env, k).toHaveProperty(k);
    if (name !== 'kolesctl') for (const k of ['KOLES_ADMIN_EMAIL', 'KOLES_SMTP_HOST', 'KOLES_SMTP_FROM', 'KOLES_SMTP_PORT', 'KOLES_SMTP_SECURE', 'KOLES_SMTP_USER', 'KOLES_SMTP_PASS']) expect(env, k).toHaveProperty(k);
    for (const k of ['KOLES_SMTP_HOST', 'KOLES_SMTP_FROM']) expect(env[k] ?? '', `${k} is optional`).not.toContain('?');
    for (const [k, v] of [...Object.entries(env), ...Object.entries(envOf(services.db!))]) if (/SECRET|PASS/.test(k)) expect([k, v]).toEqual([k, expect.stringMatching(k.endsWith('_FILE') ? /^\/secrets\/\w+$/ : /^$|^\$\{\w+(:[?-][^}]*)?\}$/)]);
  });

  // a setting made in a start command is hidden from `docker exec … kolesctl doctor`, and a replaced entry point stays root
  it('starts the image as it was built', () => {
    expect([services[app]!.command, services[app]!.entrypoint]).toEqual([undefined, undefined]);
  });
});

/** What a platform makes of `${NAME:-default}`, with the values a person gave. */
const filled = (env: Record<string, string>, given: Record<string, string> = {}) =>
  Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v.replace(/\$\{(\w+)(?::([-?])([^}]*))?\}/g, (_, n: string, op?: string, d?: string) => given[n] ?? (op === '-' ? d! : ''))]));

describe('the server gets the database password from every template, and mail works on port 465', () => {
  const HARD = 'p@ss/w0rd:%x#?&';
  const fly = (toml(read('fly/fly.toml')) as { env: Record<string, string> }).env;
  const render = (yaml(read('render/render.yaml')) as { services: Array<{ envVars: Array<{ key: string; value?: string }> }> }).services[0]!.envVars;
  const railway = Object.fromEntries([...read('railway/README.md').matchAll(/^\| `(\w+)` \| `([^`]+)`/gm)].map((m) => [m[1]!, m[2]!]));
  const servers: Array<[string, Record<string, string>, string]> = [
    ...COMPOSE.map(([name, text, app]): [string, Record<string, string>, string] => [name, filled(envOf(composeOf(text).services[app]!)), name === 'umbrel' ? 'koles_db_1' : 'db']),
    ['fly', fly, 'koles-db.internal'],
    ['render', { ...Object.fromEntries(render.map((v) => [v.key, v.value ?? ''])), KOLES_PG_HOST: 'koles-db' }, 'koles-db'],
    ['railway', { ...railway, DATABASE_URL: railway.DATABASE_URL!.replace('${{db.RAILWAY_PRIVATE_DOMAIN}}', 'db.railway.internal') }, 'db.railway.internal'],
  ];
  it.each(servers)('%s', (_name, env, host) => {
    const url = new URL(dbConfigFromEnv(undefined, { ...env, KOLES_PG_PASSWORD: HARD }).adminUrl);
    expect([url.username, decodeURIComponent(url.password), url.host, url.pathname]).toEqual(['koles', HARD, `${host}:5432`, '/koles']);
  });

  it.each(COMPOSE.filter(([name]) => name !== 'kolesctl'))('%s: no mail server is no error, 465 is TLS from the first byte, another port can ask for it', (_name, text, app) => {
    const env = envOf(composeOf(text).services[app]!);
    const smtp = (over: Record<string, string>) => smtpFromEnv({ ...filled(env, over), ...(['casaos', 'truenas'].includes(_name) && over) });
    const mail = { KOLES_SMTP_HOST: 'mail', KOLES_SMTP_FROM: 'k@example.com' };
    expect(smtp({})).toBeNull();
    expect(smtp(mail)).toMatchObject({ port: 587, secure: false });
    expect(smtp({ ...mail, KOLES_SMTP_PORT: '465' })).toMatchObject({ port: 465, secure: true });
    expect(smtp({ ...mail, KOLES_SMTP_PORT: '2465', KOLES_SMTP_SECURE: '1' })).toMatchObject({ port: 2465, secure: true });
  });
});

describe('the public demo', () => {
  const [service, ...others] = (yaml(read('demo/render.yaml')) as { services: Array<Record<string, unknown> & { envVars: Array<{ key: string; value?: string }> }> }).services;
  const env = Object.fromEntries(service!.envVars.map((v) => [v.key, v.value ?? '']));

  it('is one free service that is built from the files beside it', () => {
    expect(others).toEqual([]);
    expect(service).toMatchObject({ type: 'web', runtime: 'docker', plan: 'free', autoDeployTrigger: 'off', healthCheckPath: '/v1/health' });
    for (const f of ['dockerfilePath', 'dockerContext']) expect([f, fs.existsSync(path.join(root, service![f] as string))]).toEqual([f, true]);
    expect(service!.disk).toBeUndefined();
  });

  it('starts as a demo with what Render and start.sh give it, and tells visitors apart by a header a client cannot write', () => {
    const cfg = serverConfig({ ...env, KOLES_DEMO: '1', KOLES_AUTH_SECRET: 'a'.repeat(64), RENDER_EXTERNAL_URL: 'https://koles-demo.onrender.com' });
    expect(cfg).toMatchObject({ publicUrl: 'https://koles-demo.onrender.com', demoMode: { resetHours: 6 }, smtp: null, webhooks: null, mcp: null });
    // thirty-one such days are within the 5 GB of the plan
    expect(cfg.demoMode!.trafficMb * 31).toBeLessThanOrEqual(5000);
    expect(env.KOLES_CLIENT_IP_HEADER).toBe('cf-connecting-ip');
    expect(env.KOLES_TRUST_PROXY).toBeUndefined();
    expect(read('demo/Dockerfile')).toContain('ENV KOLES_DEMO=1');
    for (const name of Object.keys(env)) expect(read('demo/README.md')).toContain(`\`${name}\``);
  });

  // a release without the mode would start as an ordinary server, open to everyone; one before the list lets visitors meet
  it('refuses an image that does not know the mode, or does not keep visitors apart', () => {
    const mark = /grep -q '(\w+)' \/app\/(\S+)/.exec(read('demo/Dockerfile'))!;
    expect(fs.readFileSync(path.join(root, mark[2]!), 'utf8')).toContain(mark[1]);
  });

  it('its script is a shell script', () => {
    expect(spawnSync('bash', ['-n', path.join(deploy, 'demo/start.sh')], { encoding: 'utf8' })).toMatchObject({ status: 0, stderr: '' });
  });

  // HTTP sent to a Postgres on 127.0.0.1 (a host that looks for open ports) is "invalid length of startup packet" in its log
  it('its Postgres has no TCP port, and the addresses of all three logins name its socket', () => {
    const script = read('demo/start.sh');
    expect(script).toContain('-c listen_addresses= -c unix_socket_directories="$RUN"');
    expect(script).not.toMatch(/(-h |=|@)127\.0\.0\.1/);
    // the address as the script makes it in the container
    const lines = script.split('\n').filter((l) => /^(DIR|PGPORT|RUN|export DATABASE_URL)=/.test(l));
    expect(lines).toHaveLength(4);
    const DATABASE_URL = spawnSync('bash', ['-euc', [...lines, 'printf %s "$DATABASE_URL"'].join('\n')], { encoding: 'utf8', env: { PATH: process.env.PATH } }).stdout;
    const urls = Object.values(dbConfigFromEnv(undefined, { DATABASE_URL, KOLES_PG_PASSWORD: 'x' }));
    expect(urls).toHaveLength(3);
    for (const url of urls) expect(decodeURIComponent(new URL(url).hostname)).toBe('/var/lib/koles-demo/run');
  });

  it('its script refuses a folder that cannot be in an address or in the name of a socket, and touches nothing', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'koles-demo-dir-'));
    try {
      for (const dir of ['demo', `${cwd}/a demo`, `${cwd}/a%20b`, `/${'d'.repeat(89)}`]) {
        const r = spawnSync('bash', [path.join(deploy, 'demo/start.sh')], { encoding: 'utf8', cwd, env: { PATH: process.env.PATH, KOLES_DEMO_DIR: dir, PGBIN: '/nonexistent' } });
        expect([dir, r.status, r.stderr]).toEqual([dir, 1, expect.stringMatching(/KOLES_DEMO_DIR must be an absolute path .* no longer than 89 characters/)]);
      }
      expect(fs.readdirSync(cwd)).toEqual([]);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('its script deletes nothing in a folder that is not a demo’s, and starts anew in its own', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'koles-demo-dir-'));
    // there is no Postgres there: a script that gets past the folder stops right after it
    const start = () => spawnSync('bash', [path.join(deploy, 'demo/start.sh')], { encoding: 'utf8', env: { PATH: process.env.PATH, KOLES_DEMO_DIR: dir, PGBIN: '/nonexistent' } });
    try {
      const file = path.join(dir, 'files/t/space/file');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'real');
      expect(start()).toMatchObject({ status: 1, stderr: expect.stringContaining('has files in it that are not a demo\'s') });
      expect(fs.readFileSync(file, 'utf8')).toBe('real');
      fs.rmSync(path.join(dir, 'files'), { recursive: true });
      for (let life = 0; life < 2; life++) {
        const r = start();
        expect([r.status === 0, r.stderr]).toEqual([false, expect.not.stringContaining('not a demo')]);
        expect(fs.existsSync(file)).toBe(false);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, 'of a visitor');
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** `${A:-…}`, `${A:+…}` and `${A:?…}`, one inside the other. */
const fill = (v: string, env: Record<string, string | undefined>): string => {
  const inner = /\$\{(\w+)(?::([-+?])([^${}]*))?\}/;
  let out = v;
  for (let m = inner.exec(out); m; m = inner.exec(out)) {
    const [whole, name, op, word = ''] = m;
    const has = env[name!];
    if (op === '?' && !has) throw new Error(`${name}: ${word}`);
    out = out.replace(whole, () => (op === '+' ? (has ? word : '') : has || (op === '-' ? word : '')));
  }
  return out;
};

describe('the Docker quick start of the website', () => {
  const page = fs.readFileSync(path.join(root, 'site/index.html'), 'utf8');
  const code = /id="c-docker"[\s\S]*?<pre[^>]*><code>([\s\S]*?)<\/code>/.exec(page)![1]!.replace(/<[^>]+>/g, '').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
  const added = /<<EOF\n([\s\S]*?)\nEOF/.exec(code)![1]!.replace(/\$\(openssl rand -hex (\d+)\)/g, (_, n: string) => 'ab'.repeat(Number(n)));
  const example = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  /** What the server of docker-compose.yml gets from a `.env`: all of it, and over it `environment`. */
  const serverOf = (text: string) => {
    const env = parseEnv(text) as Record<string, string>;
    const compose = composeOf(fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8'));
    return { ...env, ...Object.fromEntries(Object.entries(envOf(compose.services.app!)).map(([k, v]) => [k, fill(v, env)])) };
  };

  /** The page before the install without a mail server: people still have this in their `.env`. */
  const trial = `${added}\nCOMPOSE_PROFILES=mailpit\nKOLES_SMTP_HOST=mailpit\nKOLES_SMTP_PORT=1025\nKOLES_SMTP_FROM=koles@example.com`;

  it('gives settings the server starts with, without a mail server', () => {
    expect(code).toContain('cp .env.example .env');
    expect(added).not.toContain('SMTP');
    expect(serverConfig(serverOf(`${example}\n${added}\n`))).toMatchObject({ dev: false, adminEmail: 'you@example.com', smtp: null });
  });

  it('the trial with a mailbox, as the page had it, still sends mail there', () => {
    const env = serverOf(`${example}\n${trial}\n`);
    expect(serverConfig(env)).toMatchObject({ dev: false, adminEmail: 'you@example.com', smtp: { host: 'mailpit', port: 1025, from: 'koles@example.com', auth: null } });
    // the snippet itself is enough: it does not lean on the Compose file
    expect(smtpFromEnv(parseEnv(trial) as Record<string, string>)).toMatchObject({ host: 'mailpit', from: 'koles@example.com' });
  });

  it('a copy of it from before v0.4.0, without a sender, still starts; a real mail server without one is refused, and none is no error', () => {
    const old = `${trial}\n`.replace(/^KOLES_SMTP_FROM=.*\n/m, '');
    // the Compose file fills no sender in: the server has one for the mailbox, and only for it
    const env = serverOf(`${example}\n${old}\n`);
    expect(env).not.toHaveProperty('KOLES_SMTP_FROM');
    expect(serverConfig(env).smtp).toMatchObject({ host: 'mailpit', port: 1025, from: 'Koles <koles@example.com>' });
    const real = old.replace('KOLES_SMTP_HOST=mailpit', 'KOLES_SMTP_HOST=smtp.corp.test');
    expect(real).toContain('smtp.corp.test');
    // with the profile of the mailbox still on, too
    for (const text of [real, real.replace(/^COMPOSE_PROFILES=.*\n/m, '')]) expect(() => serverConfig(serverOf(`${example}\n${text}\n`)), text).toThrow(/KOLES_SMTP_FROM is required/);
    expect(serverConfig(serverOf(`${example}\n${old.replace(/^KOLES_SMTP_\w+=.*\n/gm, '')}\n`)).smtp).toBeNull();
  });

  it('a sender named in .env reaches the server as it is, with the profile of the mailbox on or off', () => {
    const app = composeOf(fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8')).services.app!;
    expect([app.env_file, Object.keys(envOf(app)).filter((k) => k.startsWith('KOLES_SMTP_'))]).toEqual(['.env', []]);
    for (const profile of ['', 'COMPOSE_PROFILES=mailpit\n']) {
      const text = `${example}\n${added}\n${profile}KOLES_SMTP_HOST=smtp.corp.test\nKOLES_SMTP_FROM="Team <team@corp.test>"\n`;
      expect(serverConfig(serverOf(text)).smtp, text).toMatchObject({ host: 'smtp.corp.test', from: 'Team <team@corp.test>' });
    }
  });
});

/** The settings a server needs, whatever the platform calls its fields. */
const starts = (env: Record<string, string>, db: string) => {
  expect(serverConfig({ ...env, KOLES_AUTH_SECRET: 'a'.repeat(32) })).toMatchObject({ dev: false, smtp: null });
  expect(new URL(dbConfigFromEnv(undefined, { ...env, KOLES_PG_PASSWORD: 'x' }).adminUrl)).toMatchObject({ username: 'koles', host: db, pathname: '/koles' });
};

describe('what each platform asks for', () => {
  it('Coolify: the header, and its own variables', () => {
    const text = read('coolify/docker-compose.yml');
    for (const k of ['documentation', 'slogan', 'category', 'tags', 'logo', 'port']) expect(text).toMatch(new RegExp(`^# ${k}: \\S`, 'm'));
    expect(text).toContain('- SERVICE_URL_KOLES_8080');
  });

  it('Dokploy: the domain goes to a service that exposes the port; every variable of the stack that has no default is given', () => {
    const t = toml(read('dokploy/template.toml')) as { config: { domains: Array<{ serviceName: string; port: number }>; env: Record<string, string> } };
    const stack = read('dokploy/docker-compose.yml');
    const s = composeOf(stack).services.koles as Service & { expose: number[] };
    expect(t.config.domains).toMatchObject([{ serviceName: 'koles', port: s.expose[0] }]);
    expect(s.ports).toBeUndefined();
    for (const [, v] of stack.matchAll(/\$\{(\w+):\?/g)) expect(t.config.env[v!], v).toBeTruthy();
    const meta = JSON.parse(read('dokploy/meta.json')) as Record<string, unknown>;
    expect(meta).toMatchObject({ id: 'koles', version: VERSION, logo: 'koles.svg', links: { github: expect.any(String), website: expect.any(String), docs: expect.any(String) } });
    expect(all).toContain('dokploy/koles.svg');
  });

  it('Umbrel: the manifest and the proxy agree with the services; secrets come from the device', () => {
    const app = yaml(read('umbrel/umbrel-app.yml')) as Record<string, unknown>;
    expect(app).toMatchObject({ manifestVersion: 1, id: 'koles', version: VERSION.slice(1), port: expect.any(Number) });
    const { services } = composeOf(read('umbrel/docker-compose.yml'));
    expect(services.app_proxy!.environment).toMatchObject({ APP_HOST: 'koles_server_1', APP_PORT: 8080 });
    for (const v of ['APP_KOLES_AUTH_SECRET', 'APP_KOLES_POSTGRES_PASSWORD']) expect(read('umbrel/exports.sh')).toContain(`export ${v}="$(derive_entropy`);
  });

  it('Dokploy, Umbrel, CasaOS start without an administrator’s address; Umbrel and Portainer trust no proxy until told to', () => {
    for (const [name, text, app] of COMPOSE) {
      const env = filled(envOf(composeOf(text).services[app]!));
      if (['dokploy', 'umbrel', 'casaos', 'truenas', 'elestio', 'cloud'].includes(name)) expect([name, env.KOLES_ADMIN_EMAIL]).toEqual([name, '']);
      if (['umbrel', 'portainer', 'casaos', 'truenas', 'elestio'].includes(name)) expect([name, env.KOLES_TRUST_PROXY ?? '', env.KOLES_CLIENT_IP_HEADER ?? '']).toEqual([name, '', '']);
    }
    expect(read('umbrel/docker-compose.yml')).toMatch(/# KOLES_TRUST_PROXY: "1"[\s\S]*# KOLES_CLIENT_IP_HEADER:/);
    const { templates } = JSON.parse(read('portainer/templates.json')) as { templates: Array<{ env: Array<{ name: string; default?: string }> }> };
    expect(templates[0]!.env.find((e) => e.name === 'KOLES_TRUST_PROXY')!.default).toBeUndefined();
  });

  it('CasaOS: the metadata points at the service and its port', () => {
    const c = composeOf(read('casaos/docker-compose.yml'));
    const x = c['x-casaos'] as { main: string; port_map: string; description: { en_US: string } };
    expect(x).toMatchObject({ id: expect.any(String), main: 'koles', index: '/', icon: expect.any(String), title: { en_US: 'Koles' }, category: 'Productivity', version: VERSION, architectures: ['amd64', 'arm64'] });
    expect((c.services.koles!.ports as Array<{ published: string }>)[0]!.published).toBe(x.port_map);
    expect(envOf(c.services.koles!).KOLES_PUBLIC_URL).toMatch(new RegExp(`:${x.port_map}$`));
    expect(x.description.en_US).toMatch(/158 MiB idle[\s\S]*No minimum has been tested/);
  });

  it.each(['casaos', 'truenas', 'elestio'])('%s: the server reads the two secrets from the files the database makes', (name) => {
    const { services } = composeOf(read(`${name}/docker-compose.yml`));
    expect(envOf(services.koles!)).toMatchObject({ KOLES_AUTH_SECRET: '', KOLES_AUTH_SECRET_FILE: '/secrets/auth', KOLES_PG_PASSWORD_FILE: '/secrets/postgres' });
    expect(services.koles!.volumes).toContainEqual(name === 'casaos' ? expect.objectContaining({ target: '/secrets', read_only: true }) : expect.stringMatching(/:\/secrets:ro$/));
    expect(JSON.stringify(services.db!.command)).toContain('for name in auth postgres');
  });

  it('Render: the image keeps its entry point, which leaves root, and the address comes from Render', () => {
    const text = read('render/render.yaml');
    const app = (yaml(text) as { services: Array<Record<string, unknown> & { envVars: Array<{ key: string; value?: string }> }> }).services[0]!;
    // Render's documentation does not say whether dockerCommand keeps the ENTRYPOINT of the image
    expect(app).not.toHaveProperty('dockerCommand');
    const dockerfile = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8');
    expect(dockerfile).toMatch(/^ENTRYPOINT \["koles-entrypoint"\]\nCMD \["node", "apps\/server\/src\/main\.ts"\]$/m);
    const env = { ...Object.fromEntries(app.envVars.map((v) => [v.key, v.value ?? ''])), KOLES_AUTH_SECRET: 'a'.repeat(44), RENDER_EXTERNAL_URL: 'https://koles.onrender.com' };
    expect(serverConfig(env).publicUrl).toBe('https://koles.onrender.com');
  });

  // demo.test.ts sends what Render's edge sends and counts
  it('Render: the limits count the client, not a proxy and not what the client says', () => {
    const env = Object.fromEntries((yaml(read('render/render.yaml')) as { services: Array<{ envVars: Array<{ key: string; value?: string }> }> }).services[0]!.envVars.map((v) => [v.key, v.value]));
    expect([env.KOLES_CLIENT_IP_HEADER, env.KOLES_TRUST_PROXY]).toEqual(['cf-connecting-ip', undefined]);
  });

  it('Portainer: the entry asks for every variable of the stack that has no default', () => {
    const { templates } = JSON.parse(read('portainer/templates.json')) as { templates: Array<{ type: number; repository: { stackfile: string }; env: Array<{ name: string }> }> };
    expect(templates[0]).toMatchObject({ type: 3, repository: { stackfile: 'deploy/portainer/docker-compose.yml' } });
    const asked = templates[0]!.env.map((e) => e.name);
    for (const [, v] of read('portainer/docker-compose.yml').matchAll(/\$\{(\w+):\?/g)) expect(asked).toContain(v);
  });

  it('Render, Fly.io, Railway: one release, health checks, the database by its private name', () => {
    const r = yaml(read('render/render.yaml')) as { services: Array<{ name: string; type: string; image: { url: string }; healthCheckPath?: string; envVars: Array<{ key: string; fromService?: { name: string } }> }> };
    expect(r.services.map((s) => [s.name, s.type, s.image.url])).toEqual([['koles', 'web', `ghcr.io/koleshq/koles:${VERSION}`], ['koles-db', 'pserv', expect.stringMatching(/postgres:17\.\d+$/)]]);
    expect(r.services[0]!.healthCheckPath).toBe('/v1/health');
    for (const v of r.services[0]!.envVars) if (v.fromService) expect(v.fromService.name).toBe('koles-db');
    const [app, db] = ['fly/fly.toml', 'fly/postgres.toml'].map((f) => toml(read(f)) as { app: string; build: { image: string }; env: Record<string, string>; http_service?: { internal_port: number } });
    expect(app!.build.image).toBe(`ghcr.io/koleshq/koles:${VERSION}`);
    expect(app!.env.DATABASE_URL).toBe(`postgres://koles@${db!.app}.internal:5432/koles`);
    expect(app!.http_service!.internal_port).toBe(Number(app!.env.PORT));
    expect(db!.http_service).toBeUndefined();
    expect(toml(read('railway/railway.toml'))).toMatchObject({ build: { builder: 'DOCKERFILE' }, deploy: { healthcheckPath: '/v1/health' } });
  });

  it('Unraid: the two templates fit together, and no secret has a default', () => {
    const [app, db] = ['koles', 'koles-postgres'].map((f) => {
      const xml = read(`unraid/${f}.xml`);
      const fields = [...xml.matchAll(/<Config ([^>]*)\/>/g)].map((m) => Object.fromEntries([...m[1]!.matchAll(/(\w+)="([^"]*)"/g)].map((a) => [a[1]!, a[2]!])));
      for (const c of fields) expect(Object.keys(c)).toEqual(['Name', 'Target', 'Default', 'Mode', 'Description', 'Type', 'Display', 'Required', 'Mask']);
      return { xml, of: (target: string) => fields.find((c) => c.Target === target)!, env: Object.fromEntries(fields.filter((c) => c.Type === 'Variable').map((c) => [c.Target!, c.Default!])) };
    }) as [{ xml: string; of: (t: string) => Record<string, string>; env: Record<string, string> }, { xml: string; of: (t: string) => Record<string, string>; env: Record<string, string> }];
    expect(app.xml).toContain(`<Repository>ghcr.io/koleshq/koles:${VERSION}</Repository>`);
    expect(db.xml).toMatch(/<Repository>postgres:17\.\d+<\/Repository>/);
    for (const c of [app.of('KOLES_AUTH_SECRET'), app.of('KOLES_PG_PASSWORD'), db.of('POSTGRES_PASSWORD')]) expect(c).toMatchObject({ Default: '', Required: 'true', Mask: 'true' });
    // the superuser of the database is not offered to the whole network: the two meet by name on a network of their own
    expect(db.xml).not.toContain('Type="Port"');
    for (const t of [app, db]) expect(t.xml).toMatch(/<Network>koles<\/Network>[\s\S]*<Requires>[^<]*docker network create koles/);
    expect(db.xml).toContain(`<Name>${app.of('KOLES_PG_HOST').Default}</Name>`);
    starts({ ...app.env, KOLES_PUBLIC_URL: 'http://192.168.1.20:8247' }, 'koles-postgres:5432');
    for (const [, icon] of `${app.xml}${db.xml}${read('unraid/ca_profile.xml')}`.matchAll(/<(?:Icon|Screenshot)>([^<]*)</g)) {
      expect(icon).toMatch(/^https:\/\/raw\.githubusercontent\.com\/koleshq\/koles\/main\//); // other hosts are blocked
      expect(fs.existsSync(path.join(root, icon!.split('/main/')[1]!)), icon).toBe(true);
    }
  });

  it('Runtipi: every variable of the stack is a field or the platform’s own, and the secrets are long enough', () => {
    const app = JSON.parse(read('runtipi/koles/config.json')) as { version: string; form_fields: Array<{ type: string; env_variable: string; min?: number }> };
    const { services } = JSON.parse(read('runtipi/koles/docker-compose.json')) as { services: Array<{ name: string; image: string; environment: Array<{ key: string; value: string }> }> };
    expect(app.version).toBe(VERSION);
    expect(services.map((s) => s.image)).toEqual([`ghcr.io/koleshq/koles:${VERSION}`, expect.stringMatching(/^postgres:17\.\d+$/)]);
    const fields = app.form_fields.map((f) => f.env_variable);
    for (const [, v] of JSON.stringify(services).matchAll(/\$\{(\w+)\}/g)) expect([...fields, 'APP_DOMAIN', 'APP_DATA_DIR']).toContain(v);
    expect(app.form_fields.filter((f) => f.type === 'random').map((f) => f.min! >= 32)).toEqual([true, true]);
    starts(filled(Object.fromEntries(services[0]!.environment.map((e) => [e.key, e.value])), { APP_DOMAIN: 'k.example.com' }), 'koles-db:5432');
  });

  it('CapRover: every variable is declared, and what CapRover fills in passes the form’s own checks', () => {
    const text = read('caprover/koles.yml');
    const t = yaml(text) as { captainVersion: number; services: Record<string, Service>; caproverOneClickApp: { description: string; variables: Array<{ id: string; defaultValue?: string; validRegex?: string }> } };
    const vars = t.caproverOneClickApp.variables;
    expect(t.captainVersion).toBe(5);
    expect(t.caproverOneClickApp.description.length).toBeLessThanOrEqual(200);
    for (const [v] of text.matchAll(/\$\$cap_\w+/g)) expect(['$$cap_appname', '$$cap_root_domain', '$$cap_gen_random_hex', ...vars.map((x) => x.id)]).toContain(v);
    const value = (x: (typeof vars)[number]) => (x.defaultValue ?? '').replace(/\$\$cap_gen_random_hex\((\d+)\)/, (_, n: string) => 'a'.repeat(Number(n)));
    for (const x of vars) if (x.validRegex) expect(value(x), x.id).toMatch(new RegExp(x.validRegex.slice(1, -1)));
    const env = Object.fromEntries(Object.entries(envOf(t.services['$$cap_appname']!)).map(([k, v]) => [k, vars.reduce((s, x) => s.replaceAll(x.id, () => value(x)), v).replaceAll('$$cap_appname', () => 'team').replaceAll('$$cap_root_domain', () => 'example.com')]));
    starts(env, 'srv-captain--team-db:5432');
  });

  it('Cosmos: the two services share a password, and a secret is two of the platform’s, which have 24 characters', () => {
    const c = JSON.parse(read('cosmos/cosmos-compose.json')) as { services: Record<string, { image: string; environment: string[] }> };
    const [app, db] = ['{ServiceName}', '{ServiceName}-db'].map((s) => ({ image: c.services[s]!.image, env: envOf(c.services[s]! as Service) }));
    expect([app!.image, (JSON.parse(read('cosmos/description.json')) as { image: string }).image]).toEqual(Array(2).fill(`ghcr.io/koleshq/koles:${VERSION}`));
    expect(app!.env.KOLES_AUTH_SECRET).toBe('{Passwords.0}{Passwords.1}');
    expect(app!.env.KOLES_PG_PASSWORD).toBe(db!.env.POSTGRES_PASSWORD);
    const rendered = Object.fromEntries(Object.entries(app!.env).map(([k, v]) => [k, v.replace('{RootProtocol}', 'https').replace(/\{Hostnames.*\}/, 'k.example.com').replaceAll('{ServiceName}', 'koles').replace('{Context.smtpPort}', '587').replace(/\{Context\.\w+\}/, '')]));
    starts(rendered, 'koles-db:5432');
  });

  it('Cloudron, YunoHost: the version of the release', () => {
    expect(JSON.parse(read('cloudron/CloudronManifest.json'))).toMatchObject({ manifestVersion: 2, version: VERSION.slice(1), upstreamVersion: VERSION.slice(1), healthCheckPath: '/v1/health', httpPort: 8080 });
    // both are pinned after a release, to the same index
    const digest = (f: string) => /koleshq\/koles:v[\d.]+(?:@(sha256:[0-9a-f]{64}))?\s/.exec(read(f))![1];
    expect(digest('cloudron/Dockerfile')).toBe(digest('umbrel/docker-compose.yml'));
    const y = toml(read('yunohost/manifest.toml')) as { version: string; resources: { sources: { main: { url: string; sha256: string } } } };
    expect(y.version).toMatch(new RegExp(`^${VERSION.slice(1).replaceAll('.', '\\.')}~ynh\\d+$`));
    expect(y.resources.sources.main).toMatchObject({ url: expect.stringContaining(`/${VERSION}.tar.gz`), sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });

  it('cloud-init: carries the files beside it as they are now', () => {
    expect(read('cloud/cloud-init.yaml')).toBe(cloudInit());
    const c = yaml(read('cloud/cloud-init.yaml')) as { write_files: Array<{ path: string; content: string }> };
    expect(c.write_files.map((f) => f.content)).toEqual([read('cloud/docker-compose.yml'), read('cloud/koles-setup')]);
  });
});

/** A folder with a `docker` that writes down its arguments and does what `script` says. */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'koles-deploy-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const withDocker = (script: string) => {
  const dir = fs.mkdtempSync(path.join(tmp, 't-'));
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'bin/docker'), `#!/bin/sh\necho "$*" >> "${dir}/ran"\n${script}\n`, { mode: 0o755 });
  const sh = (cmd: string, args: string[], env: Record<string, string>) => {
    const r = spawnSync(cmd, args, { cwd: dir, encoding: 'utf8', env: { ...env, PATH: `${dir}/bin:${process.env.PATH}` } });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  const text = (f: string) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8') : '');
  return { dir, sh, text };
};

const server = () => {
  const d = withDocker('');
  return { ...d, setup: (...args: string[]) => d.sh('sh', [path.join(deploy, 'cloud/koles-setup'), ...args], { KOLES_HOME: d.dir }) };
};

describe('koles-setup on a cloud server', () => {
  it('refuses the example and a missing name before anything is written, then takes the right one', () => {
    const s = server();
    for (const args of [['koles.example.com'], [], ['https://chat.corp.test']]) expect(s.setup(...args).code).toBe(2);
    expect([s.text('.env'), s.text('ran')]).toEqual(['', '']);
    expect(s.setup('chat.corp.test')).toMatchObject({ code: 0, out: expect.stringContaining('running at https://chat.corp.test') });
  });

  it('keeps the settings when run again, and says so instead of ignoring another domain', () => {
    const s = server();
    s.setup('chat.corp.tset');
    const [env, ran] = [s.text('.env'), s.text('ran')];
    expect(s.setup('chat.corp.test')).toMatchObject({ code: 2, out: expect.stringMatching(/is chat\.corp\.tset\. .*KOLES_DOMAIN=chat\.corp\.test in .*\/\.env/) });
    expect([s.text('.env'), s.text('ran')]).toEqual([env, ran]);
    for (const args of [[], ['chat.corp.tset']]) expect(s.setup(...args).code).toBe(0);
    expect(s.text('.env')).toBe(env);
  });

  it('leaves single quotes for the mail password: without them Compose replaces a $ in it', () => {
    const s = server();
    s.setup('chat.corp.test');
    expect(s.text('.env')).toMatch(/single quotes.*\nKOLES_SMTP_PASS=''\n/);
  });
});

describe('the Docker image workflow does not replace a published version', () => {
  type Step = { id?: string; name?: string; if?: string; run?: string };
  const { steps } = (yaml(fs.readFileSync(path.join(root, '.github/workflows/docker-publish.yml'), 'utf8')) as { jobs: { publish: { steps: Step[] } } }).jobs.publish;
  const IMAGE = 'ghcr.io/koleshq/koles';
  const DIGEST = `sha256:${'a'.repeat(64)}`;
  const step = (find: (s: Step) => boolean, docker: string, env: Record<string, string>) => {
    const d = withDocker(docker);
    const r = d.sh('bash', ['-e', '-o', 'pipefail', '-c', steps.find(find)!.run!], { IMAGE, TAG: 'v1.2.3', GITHUB_OUTPUT: path.join(d.dir, 'output'), ...env });
    return { ...r, output: d.text('output'), ran: d.text('ran') };
  };
  const published = (docker: string, REBUILD = '') => step((s) => s.id === 'published', docker, { REBUILD });

  it('finds it, and builds only what is certainly not there, or on request', () => {
    expect(published(`echo ${DIGEST}`)).toMatchObject({ code: 0, output: `digest=${DIGEST}\n` });
    expect(published(`echo ${DIGEST}`, 'false').output).toBe(`digest=${DIGEST}\n`);
    expect(published(`echo ${DIGEST}`, 'true')).toMatchObject({ code: 0, output: '' });
    expect(published(`echo 'ERROR: ${IMAGE}:v1.2.3: not found' >&2; exit 1`)).toMatchObject({ code: 0, output: '' });
    for (const other of ["echo 'ERROR: 503 Service Unavailable' >&2; exit 1", "echo 'ERROR: host not found' >&2; exit 1", 'echo']) expect(published(other)).toMatchObject({ code: 1, output: '' });
    expect(steps.find((s) => s.id === 'build')!.if).toBe("steps.published.outputs.digest == ''");
  });

  it('copies its index to every other name', () => {
    const copy = step((s) => s.name === 'Copy the published version', '', { DIGEST, TAGS: `${IMAGE}:v1.2.3\n${IMAGE}:latest\ndocker.io/koleshq/koles:v1.2.3` });
    expect(copy.code).toBe(0);
    expect(copy.ran).toBe([`${IMAGE}:latest`, 'docker.io/koleshq/koles:v1.2.3'].map((t) => `buildx imagetools create --tag ${t} ${IMAGE}@${DIGEST}\n`).join(''));
  });
});
