/**
 * Start-up configuration of a server: environment → checked settings. Everything unsafe is refused here, before the
 * database is touched, with a message that names the variable. Pure — the tests call it with their own `env`.
 *
 * Development mode (KOLES_DEV=1) prints sign-in codes, serves the dev mailbox and accepts a fixed session secret, so it
 * runs only on this machine: never with NODE_ENV=production, never with a public KOLES_PUBLIC_URL.
 */
import type { RegistrationMode } from './registration.ts';
import { smtpFromEnv, type SmtpConfig } from './mailer.ts';
import { vapidFromEnv, type VapidKeys } from './push/vapid.ts';
import { DEMO_MODULES } from './demo/modules.ts';
import { limitFromEnv, mcpRateFromEnv, type McpRate } from './rate-limit.ts';
import { secretFrom } from './secret-file.ts';

export type Env = Record<string, string | undefined>;

export const DEFAULT_MODULES = ['tasks', 'messenger'] as const;
/** The value earlier versions fell back to: known to everyone who read the source. */
const KNOWN_INTERNAL_SECRET = 'dev-internal-secret';
export const DEV_AUTH_SECRET = 'koles-dev-only-secret-never-use-in-production-0000';
const MIN_AUTH_SECRET = 32;
const MIN_INTERNAL_SECRET = 16;

export interface ServerConfig {
  dev: boolean;
  /** Demo data and its accounts (KOLES_SEED=1, development only). */
  seed: boolean;
  publicUrl: string;
  host: string;
  port: number;
  modules: string[];
  /** Module → URL of the process that hosts it. */
  remotes: Record<string, string>;
  /** Null: this process has no `/internal/*` endpoints. */
  internalSecret: string | null;
  /** Null: in development letters go to the dev mailbox; elsewhere there is no mail, and the first administrator comes in by a link (ADR 0026). */
  smtp: SmtpConfig | null;
  /** MCP for agents at `/mcp` (ADR 0023); null: KOLES_MCP=0, the path does not exist. */
  mcp: { rate: McpRate; maxChars?: number } | null;
  /** OAuth 2.1 for `/mcp` (ADR 0024); null: KOLES_OAUTH=0, only personal tokens. It needs https, or an address of this machine. */
  oauth: Record<string, never> | null;
  /** Web push (ADR 0026); null: KOLES_PUSH=0. `keys` null — the pair kept in the database. */
  push: { keys: VapidKeys | null; subject?: string } | null;
  /** Webhooks, outgoing and incoming (ADR 0027); null: KOLES_WEBHOOKS=0. `allowPrivate` — outgoing ones may reach a private network. */
  webhooks: { allowPrivate: boolean } | null;
  /** A password for one demo account, for a public stand (KOLES_DEMO_LOGIN=1); null — there is no such way in. */
  demo: DemoLogin | null;
  /** A public demo (KOLES_DEMO=1, ADR 0029): a workspace of their own for every visitor, wiped on a schedule; null — an ordinary server. */
  demoMode: DemoMode | null;
  adminEmail: string | null;
  /** Self-Hosted Pro (ADR 0025): the key as given — a bad one does not stop the server — and whether to ask about a renewal. */
  license: { key: string | null; refresh: boolean };
}

export interface DemoLogin {
  email: string;
  password: string;
}

export interface DemoMode {
  /** Everything is wiped at every multiple of this many hours of the UTC day. */
  resetHours: number;
  /** Workspaces given out between two resets. */
  spaces: number;
  /** What it may send in a UTC day, in MB. */
  trafficMb: number;
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

const list = (v: string | undefined) => (v ?? '').split(',').map((x) => x.trim()).filter(Boolean);
export const isDev = (env: Env = process.env) => env.KOLES_DEV === '1';

/** This machine only: `localhost`, `*.localhost`, 127.0.0.0/8, `[::1]`. */
export function isLoopbackUrl(url: string): boolean {
  const h = new URL(url).hostname.toLowerCase();
  return h === 'localhost' || h.endsWith('.localhost') || h === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

/** The address as it was given: KOLES_PUBLIC_URL, else the one Render gives every web service (its onrender.com address). */
export const givenPublicUrl = (env: Env = process.env) => env.KOLES_PUBLIC_URL?.trim() || env.RENDER_EXTERNAL_URL?.trim() || undefined;

function publicUrlOf(env: Env): string {
  const raw = givenPublicUrl(env) ?? 'http://localhost:5210';
  const url = URL.canParse(raw) ? new URL(raw) : null;
  if (!url || !/^https?:$/.test(url.protocol)) throw new ConfigError(`KOLES_PUBLIC_URL must be an http(s) address, got ${JSON.stringify(raw)}`);
  if (url.pathname !== '/' || url.search || url.hash) throw new ConfigError('KOLES_PUBLIC_URL is an origin such as https://koles.example.com, without a path');
  return url.origin;
}

function portOf(v: string | undefined): number {
  const n = Number(v?.trim() || 4010);
  if (!Number.isInteger(n) || n < 1 || n > 65_535) throw new ConfigError(`PORT must be a number from 1 to 65535, got ${JSON.stringify(v)}`);
  return n;
}

/** The secret of the process-to-process endpoints; null switches them off. */
export function internalSecretOf(env: Env = process.env): string | null {
  const s = env.KOLES_INTERNAL_SECRET?.trim();
  if (!s) return null;
  if (isDev(env)) return s;
  if (s === KNOWN_INTERNAL_SECRET) throw new ConfigError('KOLES_INTERNAL_SECRET has the well-known development value: set your own (openssl rand -hex 32)');
  if (s.length < MIN_INTERNAL_SECRET) throw new ConfigError(`KOLES_INTERNAL_SECRET must be at least ${MIN_INTERNAL_SECRET} characters (openssl rand -hex 32)`);
  return s;
}

/** The secret that signs sessions: KOLES_AUTH_SECRET, or the file KOLES_AUTH_SECRET_FILE. Only development mode has a default. */
export function authSecretOf(env: Env = process.env): string | undefined {
  const s = checked(() => secretFrom(env, 'KOLES_AUTH_SECRET'))?.trim();
  if (isDev(env)) return s || undefined;
  if (!s) throw new ConfigError('KOLES_AUTH_SECRET is required (openssl rand -hex 32); a default exists only with KOLES_DEV=1');
  if (s === DEV_AUTH_SECRET) throw new ConfigError('KOLES_AUTH_SECRET has the well-known development value: set your own (openssl rand -hex 32)');
  if (s.length < MIN_AUTH_SECRET) throw new ConfigError(`KOLES_AUTH_SECRET must be at least ${MIN_AUTH_SECRET} characters (openssl rand -hex 32)`);
  return s;
}

export function registrationModeOf(env: Env = process.env): RegistrationMode {
  const v = env.KOLES_REGISTRATION_MODE?.trim();
  if (!v) return isDev(env) ? 'open' : 'invite_only';
  if (v !== 'open' && v !== 'invite_only') throw new ConfigError(`KOLES_REGISTRATION_MODE must be open or invite_only, got ${JSON.stringify(v)}`);
  return v;
}

export function adminEmailOf(env: Env = process.env): string | null {
  const v = env.KOLES_ADMIN_EMAIL?.trim().toLowerCase();
  if (!v) return null;
  if (!/^\S+@\S+$/.test(v)) throw new ConfigError(`KOLES_ADMIN_EMAIL must be an email address, got ${JSON.stringify(v)}`);
  return v;
}

/** KOLES_MCP=0 switches `/mcp` off; its limits, and how long one answer may be (4 000 – 40 000 characters). */
export function mcpOf(env: Env = process.env): ServerConfig['mcp'] {
  const on = env.KOLES_MCP?.trim() || '1';
  if (on !== '0' && on !== '1') throw new ConfigError(`KOLES_MCP is 1 or 0, got ${JSON.stringify(on)}`);
  const rate = checked(() => mcpRateFromEnv(env));
  const maxChars = checked(() => limitFromEnv(env, 'KOLES_MCP_MAX_CHARS', 16_000));
  if (maxChars < 4000 || maxChars > 40_000) throw new ConfigError(`KOLES_MCP_MAX_CHARS must be from 4000 to 40000, got ${maxChars}`);
  return on === '0' ? null : { rate, maxChars };
}

/** KOLES_OAUTH=0 leaves `/mcp` with personal tokens only. */
export function oauthOf(env: Env = process.env): ServerConfig['oauth'] {
  const on = env.KOLES_OAUTH?.trim() || '1';
  if (on !== '0' && on !== '1') throw new ConfigError(`KOLES_OAUTH is 1 or 0, got ${JSON.stringify(on)}`);
  return on === '0' ? null : {};
}

/** KOLES_PUSH=0 switches web push off; KOLES_VAPID_* give it a key pair of the operator's. */
export function pushOf(env: Env = process.env): ServerConfig['push'] {
  const on = env.KOLES_PUSH?.trim() || '1';
  if (on !== '0' && on !== '1') throw new ConfigError(`KOLES_PUSH is 1 or 0, got ${JSON.stringify(on)}`);
  const keys = checked(() => vapidFromEnv(env));
  const subject = env.KOLES_VAPID_SUBJECT?.trim() || undefined;
  if (subject && !/^(?:https:\/\/|mailto:)\S+$/.test(subject)) throw new ConfigError('KOLES_VAPID_SUBJECT is an https:// address or mailto:you@example.com');
  return on === '0' ? null : { keys, ...(subject && { subject }) };
}

/** KOLES_WEBHOOKS=0 switches webhooks off, outgoing and incoming; KOLES_WEBHOOKS_ALLOW_PRIVATE=1 lets outgoing ones reach the private network. */
export function webhooksOf(env: Env = process.env): ServerConfig['webhooks'] {
  const on = env.KOLES_WEBHOOKS?.trim() || '1';
  if (on !== '0' && on !== '1') throw new ConfigError(`KOLES_WEBHOOKS is 1 or 0, got ${JSON.stringify(on)}`);
  const lan = env.KOLES_WEBHOOKS_ALLOW_PRIVATE?.trim() || '0';
  if (lan !== '0' && lan !== '1') throw new ConfigError(`KOLES_WEBHOOKS_ALLOW_PRIVATE is 1 or 0, got ${JSON.stringify(lan)}`);
  return on === '0' ? null : { allowPrivate: lan === '1' };
}

/**
 * KOLES_LICENSE_KEY and KOLES_LICENSE_REFRESH (ADR 0025). The key is not checked here: with a wrong one the server starts,
 * reports it and works without a license.
 */
export function licenseOf(env: Env = process.env): ServerConfig['license'] {
  const on = env.KOLES_LICENSE_REFRESH?.trim() || '0';
  if (on !== '0' && on !== '1') throw new ConfigError(`KOLES_LICENSE_REFRESH is 1 or 0, got ${JSON.stringify(on)}`);
  return { key: env.KOLES_LICENSE_KEY?.trim() || null, refresh: on === '1' };
}

const MIN_DEMO_PASSWORD = 16;
/** Sign-in by a password exists for one account of a stand made to be shown, and only when all three variables say so. */
export function demoOf(env: Env = process.env): DemoLogin | null {
  const on = env.KOLES_DEMO_LOGIN?.trim() || '0';
  if (on !== '0' && on !== '1') throw new ConfigError(`KOLES_DEMO_LOGIN is 1 or 0, got ${JSON.stringify(on)}`);
  const email = env.KOLES_DEMO_EMAIL?.trim().toLowerCase();
  const password = env.KOLES_DEMO_PASSWORD?.trim();
  if (on === '0') return null;
  if (!email || !/^\S+@\S+$/.test(email)) throw new ConfigError('KOLES_DEMO_LOGIN=1 needs KOLES_DEMO_EMAIL, the address of the demo account');
  if (!password || password.length < MIN_DEMO_PASSWORD) throw new ConfigError(`KOLES_DEMO_LOGIN=1 needs KOLES_DEMO_PASSWORD of at least ${MIN_DEMO_PASSWORD} characters (openssl rand -base64 24)`);
  if (email === adminEmailOf(env)) throw new ConfigError('KOLES_DEMO_EMAIL must not be KOLES_ADMIN_EMAIL: the demo account is given to strangers');
  return { email, password };
}

/** So that the resets fall on the same hours every day. */
const DEMO_RESET_HOURS = [1, 2, 3, 4, 6, 8, 12, 24];
/** What a demo never has: each of these reaches the world outside, costs its operator money or belongs to a server with real people. */
const NOT_IN_DEMO = [
  'KOLES_SMTP_HOST',
  'KOLES_ADMIN_EMAIL',
  'KOLES_GOOGLE_CLIENT_ID',
  'KOLES_ANTHROPIC_API_KEY',
  'KOLES_LICENSE_KEY',
  'KOLES_REMOTE',
  'KOLES_INTERNAL_SECRET',
  'KOLES_S3_BUCKET',
];

/**
 * KOLES_DEMO=1: a public demo (ADR 0029). It wipes its database on a schedule, so it starts only on one of its own (demo/demo.ts),
 * and refuses the settings of a real server instead of quietly ignoring them.
 */
export function demoModeOf(env: Env = process.env): DemoMode | null {
  const on = env.KOLES_DEMO?.trim() || '0';
  if (on !== '0' && on !== '1') throw new ConfigError(`KOLES_DEMO is 1 or 0, got ${JSON.stringify(on)}`);
  if (on === '0') return null;
  const resetHours = checked(() => limitFromEnv(env, 'KOLES_DEMO_RESET_HOURS', 6));
  if (!DEMO_RESET_HOURS.includes(resetHours)) throw new ConfigError(`KOLES_DEMO_RESET_HOURS must be one of ${DEMO_RESET_HOURS.join(', ')}, got ${resetHours}`);
  const spaces = checked(() => limitFromEnv(env, 'KOLES_DEMO_SPACES', 200));
  const trafficMb = checked(() => limitFromEnv(env, 'KOLES_DEMO_TRAFFIC_MB', 1000));
  if (isDev(env)) throw new ConfigError('KOLES_DEMO=1 cannot run with KOLES_DEV=1: development mode opens test endpoints to every visitor');
  if (env.KOLES_DEMO_LOGIN?.trim() === '1') throw new ConfigError('KOLES_DEMO=1 lets everyone in without a password: unset KOLES_DEMO_LOGIN');
  if (env.KOLES_MIGRATE?.trim() === '0') throw new ConfigError('KOLES_DEMO=1 wipes its database as its administrator: unset KOLES_MIGRATE');
  // the sign-in would make an account without a workspace for whoever a reset has just sent away
  if (registrationModeOf(env) === 'open') throw new ConfigError('KOLES_DEMO=1 registers nobody: unset KOLES_REGISTRATION_MODE');
  const found = NOT_IN_DEMO.find((name) => env[name]?.trim());
  if (found) throw new ConfigError(`KOLES_DEMO=1 is a demo open to everyone and does not use ${found}: unset it`);
  const strange = list(env.KOLES_MODULES).find((m) => !DEMO_MODULES.includes(m));
  if (strange) throw new ConfigError(`KOLES_DEMO=1 has only the modules ${DEMO_MODULES.join(' and ')}: nobody has checked that visitors cannot reach each other through ${strange}`);
  const url = publicUrlOf(env);
  if (!url.startsWith('https://') && !isLoopbackUrl(url)) throw new ConfigError(`KOLES_DEMO=1 needs https, or its session cookies travel in the open: KOLES_PUBLIC_URL is ${url}`);
  // a workspace opens only from the network it was entered from: behind a proxy everybody would seem to be in one
  if (url.startsWith('https://') && !env.KOLES_CLIENT_IP_HEADER?.trim() && env.KOLES_TRUST_PROXY !== '1') throw new ConfigError('KOLES_DEMO=1 behind https must know how the proxy names a visitor: set KOLES_CLIENT_IP_HEADER (on Render and behind Cloudflare cf-connecting-ip), or KOLES_TRUST_PROXY=1 when it is the last address of X-Forwarded-For');
  return { resetHours, spaces, trafficMb };
}

function checked<T>(read: () => T): T {
  try {
    return read();
  } catch (e) {
    throw new ConfigError((e as Error).message);
  }
}

/** `extra` — modules a Pro build adds: hosted by default like the others. */
export function serverConfig(env: Env = process.env, extra: readonly string[] = []): ServerConfig {
  const dev = isDev(env);
  const publicUrl = publicUrlOf(env);
  if (dev && env.NODE_ENV === 'production') throw new ConfigError('KOLES_DEV=1 cannot run with NODE_ENV=production: development mode shows sign-in codes to anyone who can reach the server');
  if (dev && !isLoopbackUrl(publicUrl)) throw new ConfigError(`KOLES_DEV=1 works only on this machine, but KOLES_PUBLIC_URL is ${publicUrl}: unset KOLES_DEV or use a localhost address`);
  const seed = env.KOLES_SEED === '1';
  if (seed && !dev) throw new ConfigError('KOLES_SEED=1 creates demo accounts and needs KOLES_DEV=1');
  if (env.KOLES_AI_FAKE === '1' && !dev) throw new ConfigError('KOLES_AI_FAKE=1 is a test stand-in and needs KOLES_DEV=1; set KOLES_ANTHROPIC_API_KEY to use AI');

  const smtp = dev ? null : checked(() => smtpFromEnv(env));
  authSecretOf(env);
  registrationModeOf(env);

  const remotes: Record<string, string> = {};
  for (const x of list(env.KOLES_REMOTE)) {
    const at = x.indexOf('=');
    if (at < 1 || !URL.canParse(x.slice(at + 1))) throw new ConfigError(`KOLES_REMOTE is a list of module=url, got ${JSON.stringify(x)}`);
    remotes[x.slice(0, at)] = x.slice(at + 1);
  }
  const internalSecret = internalSecretOf(env);
  if (Object.keys(remotes).length && !internalSecret) throw new ConfigError('KOLES_REMOTE needs KOLES_INTERNAL_SECRET, the same value in both processes');
  const named = list(env.KOLES_MODULES);
  const demoMode = demoModeOf(env);
  const modules = named.length ? named : (demoMode ? [...DEMO_MODULES] : [...DEFAULT_MODULES, ...extra]).filter((m) => !remotes[m]);

  // A demo offers none of the ways out of the server, whatever the environment says about them.
  const out = demoMode ? { mcp: null, oauth: null, push: null, webhooks: null } : { mcp: mcpOf(env), oauth: oauthOf(env), push: pushOf(env), webhooks: webhooksOf(env) };

  // Development mode listens on this machine only unless told otherwise: the dev mailbox must not be on the local network.
  return { dev, seed, publicUrl, host: env.KOLES_HOST?.trim() || (dev ? '127.0.0.1' : '0.0.0.0'), port: portOf(env.PORT), modules, remotes, internalSecret, smtp, ...out, demo: demoOf(env), demoMode, adminEmail: adminEmailOf(env), license: licenseOf(env) };
}
