/**
 * Sign-in from the browser (ADR 0012 §2): a 6-digit code by email, Google when the server has it configured.
 * The session is an HttpOnly cookie set by the server (Better Auth under /api/auth) — the client never holds a token.
 * Signing out deletes the local caches (IndexedDB) of every account the device was signed in with (grill M9).
 */
import { api, cacheName } from './store.ts';
import { forgetRecent } from './palette.ts';

export interface AuthConfig {
  google: boolean;
  emailCode: boolean;
  dev: boolean;
  /** `invite_only`: a code is sent only to people with an account or an invite. */
  registration?: 'open' | 'invite_only';
  /** Nobody has an account yet, and the server has no mail or no administrator's address: the link it printed makes the first administrator (`/setup`). */
  setup?: { /** `fixed`: the address is the server's setting; `ask`: the form asks for it. */ email: 'fixed' | 'ask'; /** The link is older than an hour: a restart prints a new one. */ expired?: true };
  /** A public stand: its demo account signs in by a password (ADR 0024). */
  demo?: true;
  /** A public demo (KOLES_DEMO=1, ADR 0029): one click gives a workspace of one's own, and there is no other way in. */
  demoMode?: DemoInfo;
}

/** A demo wipes everything at every multiple of `resetHours` of the UTC day. */
export interface DemoInfo {
  resetHours: number;
  nextResetAt: string;
  /** In `me` only: what every id made in this workspace begins with (`newId`). */
  ids?: string;
}

export interface SpaceRef {
  id: string;
  slug: string;
  name: string;
  kind: 'personal' | 'team';
  role: 'owner' | 'admin' | 'member' | 'guest';
}

export interface PendingInvite {
  id: string;
  space: { name: string; slug: string };
  role: SpaceRef['role'];
  invitedBy: string;
  expiresAt: string;
}

/**
 * A team space bound to the account's mail domain (ADR 0012 §4, grill S8) — "your colleagues are already on Koles": join at
 * once (`auto`) or ask to join (`request`, an admin approves). Only a verified address sees them.
 */
export interface DomainSpace {
  id: string;
  slug: string;
  name: string;
  members: number;
  policy: 'request' | 'auto';
  domain: string;
  /** The account is in it already. */
  member: boolean;
  /** Its request to this space: waiting, declined — or none. */
  request: 'pending' | 'declined' | null;
}

/** The signed-in account with its spaces and the invites waiting for its address (`GET /v1/me` without a space). */
export interface AccountMe {
  /** `timeZone`: the IANA zone the server keeps for this account (null = UTC, ADR 0017 §2). */
  account: { id: string; email: string; name: string; image: string | null; emailVerified: boolean; timeZone: string | null };
  spaces: SpaceRef[];
  invites: PendingInvite[];
  /** Team spaces it may join by its mail domain (S1); absent from older servers. */
  domainSpaces?: DomainSpace[];
}

/** Join a team space through the account's mail domain: `member` at once, or a request (`pending`; `declined` stays). */
export const joinByDomain = (spaceId: string, accountId: string) =>
  api<{ result: { status: 'member' | 'pending' | 'declined'; slug: string; name: string; id?: string } }>('POST', '/v1/join', { spaceId }, { account: accountId });

export const authConfig = () => api<AuthConfig>('GET', '/v1/auth-config');

export const sendCode = (email: string) => api<{ success: boolean }>('POST', '/api/auth/email-otp/send-verification-otp', { email: email.trim(), type: 'sign-in' });

export const verifyCode = (email: string, otp: string) => api<{ user: { id: string; email: string } }>('POST', '/api/auth/sign-in/email-otp', { email: email.trim(), otp });

/** The first administrator, by the link a server without mail printed (ADR 0026): signed in, with the first team space. */
export const claimSetup = (input: { token: string; name: string; space: string; email?: string }) =>
  api<{ user: { id: string; email: string }; space: { slug: string; name: string } | null }>('POST', '/v1/auth/bootstrap', input);

/** The demo account of a public stand; anywhere else there is no such endpoint. */
export const demoSignIn = (email: string, password: string) => api<{ user: { id: string; email: string } }>('POST', '/v1/demo/sign-in', { email: email.trim(), password });

/** Into the public demo: the workspace this browser has there, or a new one. Answers its slug. */
export async function enterDemo(): Promise<string> {
  // what earlier visits left on this device belongs to accounts that were wiped
  if (!(await listAccounts()).accounts.length) await forgetDevice();
  return (await api<{ space: string }>('POST', '/v1/demo/enter')).space;
}

/** Starts the Google redirect; the browser comes back to `callbackURL` signed in. */
export async function signInWithGoogle(callbackURL: string) {
  const r = await api<{ url?: string }>('POST', '/api/auth/sign-in/social', { provider: 'google', callbackURL, errorCallbackURL: '/login' });
  if (r.url) location.assign(r.url);
}

/** One account signed in on this device. */
export interface DeviceAccount extends AccountMe {
  /** The device's default account (requests without a pinned account act as it). */
  active: boolean;
}

/** Every account signed in on this device (≤ `max`), the default one first; empty when signed out. */
export async function listAccounts(): Promise<{ accounts: DeviceAccount[]; max: number }> {
  try {
    return await api<{ accounts: DeviceAccount[]; max: number }>('GET', '/v1/accounts');
  } catch (e) {
    if ((e as { status?: number }).status === 401) return { accounts: [], max: 5 };
    throw e;
  }
}

/** Make an account the device default (when a space of that account is chosen). */
export const setActiveAccount = (accountId: string) => api('POST', '/v1/accounts/active', { accountId });

/** Sign one account out of this device and delete its local caches; the other accounts stay signed in. */
export async function signOutAccount(accountId: string): Promise<string[]> {
  await api('POST', '/v1/accounts/sign-out', { accountId });
  forgetLastSpace(accountId);
  return deleteCaches(accountId);
}

/** The account (null when signed out): the pinned one, or the device default. */
export async function loadAccount(accountId?: string): Promise<AccountMe | null> {
  try {
    return await api<AccountMe>('GET', '/v1/me', undefined, { account: accountId });
  } catch (e) {
    if ((e as { status?: number }).status === 401) return null;
    throw e;
  }
}

/** The browser's IANA time zone, or null where `Intl` cannot say. */
export function browserTimeZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

/**
 * Keep the server's time zone of the account equal to the browser's (ADR 0017 §2): called after sign-in and on every
 * start of the shell, it sends `PUT /v1/me/time-zone` only when they differ — a move or a trip updates itself. Jobs use
 * the zone for the person's "today". Best effort: a refused or failed update is ignored until the next start.
 */
export async function syncTimeZone(stored: string | null | undefined, accountId?: string): Promise<string | null> {
  const tz = browserTimeZone();
  if (!tz || tz === stored || (stored == null && tz === 'UTC')) return null;
  try {
    return (await api<{ timeZone: string }>('PUT', '/v1/me/time-zone', { timeZone: tz }, { account: accountId })).timeZone;
  } catch {
    return null;
  }
}

/** URL path of a space: team `/acme`, personal `p-alex` → `/p/alex` (grill M6). */
export const spacePath = (slug: string) => (slug.startsWith('p-') ? `/p/${slug.slice(2)}` : `/${slug}`);

/** Every local cache of an account on this device. */
export const deleteCaches = (accountId: string) => deleteDatabases(cacheName(accountId, ''));

/** The caches of every account, and where each of them was. */
async function forgetDevice(): Promise<void> {
  await deleteDatabases('koles:').catch(() => undefined);
  try {
    for (const key of Object.keys(localStorage)) if (/^koles(:offline:|\.lastSpace)/.test(key)) localStorage.removeItem(key);
  } catch {
    /* storage unavailable */
  }
}

async function deleteDatabases(prefix: string): Promise<string[]> {
  const names = (await indexedDB.databases()).map((d) => d.name ?? '').filter((n) => n.startsWith(prefix));
  await Promise.all(
    names.map(
      (n) =>
        new Promise<void>((resolve) => {
          // Blocked means a connection is still open somewhere (another tab): deletion completes when it closes.
          const t = setTimeout(resolve, 3000);
          const req = indexedDB.deleteDatabase(n);
          const done = () => {
            clearTimeout(t);
            resolve();
          };
          req.addEventListener('success', done);
          req.addEventListener('error', done);
        }),
    ),
  );
  return names;
}

/** Sign every account out of this device and delete all their local caches — nothing stays on a shared computer. */
export async function logout(current?: { accountId: string }): Promise<string[]> {
  const accounts = new Set<string>(current ? [current.accountId] : []);
  for (const a of (await listAccounts().catch(() => ({ accounts: [] }))).accounts) accounts.add(a.account.id);
  await api('POST', '/api/auth/sign-out', {}).catch(() => undefined);
  const deleted: string[] = [];
  for (const a of accounts) {
    deleted.push(...(await deleteCaches(a)));
    forgetLastSpace(a);
  }
  return deleted;
}

/** The space this account was last in on this device — where the app opens after sign-in (grill, routing). */
export function lastSpace(accountId: string): string | null {
  try {
    return localStorage.getItem(`koles.lastSpace:${accountId}`);
  } catch {
    return null;
  }
}
/** The space last open on this device, whichever account it was. */
export function lastDeviceSpace(): string | null {
  try {
    return localStorage.getItem('koles.lastSpace');
  } catch {
    return null;
  }
}
export function rememberSpace(accountId: string, slug: string) {
  try {
    localStorage.setItem(`koles.lastSpace:${accountId}`, slug);
    localStorage.setItem('koles.lastSpace', slug);
  } catch {
    /* storage unavailable */
  }
}
/** Per account: this browser shows its notifications (`apps/web/src/push.ts`). */
export const PUSH_FLAG = 'koles.push:';
function forgetLastSpace(accountId: string) {
  try {
    localStorage.removeItem(`${PUSH_FLAG}${accountId}`); // the server's row went with the session
    localStorage.removeItem(`koles.lastSpace:${accountId}`);
  } catch {
    /* storage unavailable */
  }
  forgetRecent(accountId);
}
