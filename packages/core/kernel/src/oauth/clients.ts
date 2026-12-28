/**
 * The applications that ask for access (ADR 0024). Two kinds, both public — no secrets, so nothing of theirs is kept but a name
 * and the addresses a code may be sent to: a Client ID Metadata Document (the id is the https address of the application's own
 * description, read here and cached) and Dynamic Client Registration (RFC 7591) for clients that have not moved to it.
 * An application proves nothing about its name; the consent page therefore shows where the code goes.
 */
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { as, CORE_ROLE } from '../db.ts';
import type { Kernel } from '../kernel.ts';
import { plainName } from '../spaces.ts';
import { FetchRefused, isOpenUrl, NET, readJson, type Net } from './net.ts';

/** An error an OAuth client is told, by its registered code. */
export class OAuthError extends Error {
  override name = 'OAuthError';
  readonly code: string;
  readonly status: 400 | 401 | 403 | 429;
  constructor(code: string, message: string, status: 400 | 401 | 403 | 429 = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export interface OAuthClient {
  id: string;
  kind: 'dcr' | 'cimd';
  name: string;
  uri: string | null;
  redirectUris: string[];
}

export const REDIRECTS_MAX = 10;
const URI_MAX = 1000;
const DCR_ID = /^koles_app_[A-Za-z0-9_-]{22}$/;
/** An application's description is read again after this: what it asks for, but no less and no more. */
const CACHE_S = { min: 300, dflt: 3600, max: 86_400 } as const;
/** An application registered this long ago and never allowed anywhere is forgotten. */
export const UNUSED_DAYS = 7;

/* ------------------------------------------------------------------ where a code may go */

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const isLoopback = (u: URL) => u.protocol === 'http:' && LOOPBACK.has(u.hostname);
/** Schemes of desktop applications; any other must be a domain of its owner backwards (RFC 8252 §7.1), which has a dot. */
const APPS = new Set(['cursor:', 'vscode:', 'vscode-insiders:', 'windsurf:', 'claude:', 'zed:']);

/** https, this device (`http://localhost`, `127.0.0.1`, `[::1]`), or an application's own scheme. */
export function isRedirectUri(raw: string): boolean {
  // oxlint-disable-next-line no-control-regex -- finding control characters is the point
  if (raw.length > URI_MAX || /[\u0000-\u0020\u007f]/.test(raw) || !URL.canParse(raw)) return false;
  const u = new URL(raw);
  if (raw.includes('#') || u.username || u.password) return false;
  return u.protocol === 'https:' || isLoopback(u) || APPS.has(u.protocol) || /^[a-z][a-z0-9+-]*(?:\.[a-z0-9+-]+)+:$/.test(u.protocol);
}

/** Letter by letter, except the port of this device: an application listens on whichever is free (RFC 8252 §7.3). */
export function redirectAllowed(asked: string, registered: readonly string[]): boolean {
  if (!isRedirectUri(asked)) return false;
  if (registered.includes(asked)) return true;
  const a = new URL(asked);
  if (!isLoopback(a)) return false;
  a.port = '';
  return registered.some((r) => {
    const b = new URL(r);
    if (!isLoopback(b)) return false;
    b.port = '';
    return a.href === b.href;
  });
}

/** What a person reads about where the answer goes. */
export function redirectTarget(raw: string): { kind: 'site' | 'device'; host: string } {
  const u = new URL(raw);
  return u.protocol === 'https:' ? { kind: 'site', host: u.host } : { kind: 'device', host: isLoopback(u) ? u.hostname : u.protocol.slice(0, -1) };
}

/* ------------------------------------------------------------------ metadata */

const Metadata = z.object({
  client_name: z.string().max(200).optional(),
  client_uri: z.string().max(URI_MAX).optional(),
  redirect_uris: z.array(z.string().max(URI_MAX)).min(1).max(REDIRECTS_MAX),
  grant_types: z.array(z.string().max(100)).max(10).optional(),
  response_types: z.array(z.string().max(100)).max(10).optional(),
  token_endpoint_auth_method: z.string().max(100).optional(),
});

function described(raw: unknown): Omit<OAuthClient, 'id' | 'kind'> {
  const r = Metadata.safeParse(raw);
  if (!r.success) throw new OAuthError('invalid_client_metadata', `the application’s description is wrong: ${r.error.issues[0]?.path.join('.') || 'not an object'}`);
  const m = r.data;
  if (!m.redirect_uris.every(isRedirectUri)) throw new OAuthError('invalid_redirect_uri', 'a redirect address must be https, this device over http, or the application’s own scheme');
  if (m.grant_types && !m.grant_types.includes('authorization_code')) throw new OAuthError('invalid_client_metadata', 'only the authorization_code grant is supported');
  if (m.response_types && !m.response_types.includes('code')) throw new OAuthError('invalid_client_metadata', 'only the code response type is supported');
  const uri = m.client_uri && URL.canParse(m.client_uri) && new URL(m.client_uri).protocol === 'https:' ? m.client_uri : null;
  return { name: plainName(m.client_name) || redirectTarget(m.redirect_uris[0]!).host, uri, redirectUris: [...new Set(m.redirect_uris)] };
}

/* ------------------------------------------------------------------ storage */

const inCore = <T>(k: Kernel, fn: (q: (sql: string, p: unknown[]) => Promise<{ rows: unknown[] }>) => Promise<T>) =>
  k.db.systemTx(async (tx) => {
    await as(tx, CORE_ROLE);
    return fn((sql, p) => tx.query(sql, p));
  });
const COLS = `id, kind, name, uri, redirect_uris as "redirectUris"`;

/** RFC 7591: open to anyone, as the specification has it — hence the limits of its endpoint. */
export async function registerClient(k: Kernel, raw: unknown): Promise<OAuthClient & { issuedAt: number }> {
  const d = described(raw);
  const id = `koles_app_${randomBytes(16).toString('base64url')}`;
  const row = await inCore(k, async (q) => (await q(`insert into core.oauth_client (id, kind, name, uri, redirect_uris) values ($1, 'dcr', $2, $3, $4) returning created_at as at`, [id, d.name, d.uri, d.redirectUris])).rows[0] as { at: Date });
  return { id, kind: 'dcr', ...d, issuedAt: Math.floor(row.at.getTime() / 1000) };
}

/** An address that names an application: https with a path, spelled the one way it can be. */
const isDocumentId = (id: string) => isOpenUrl(id) && new URL(id).pathname !== '/' && new URL(id).href === id;

export interface ClientSource {
  net?: Net;
  timeoutMs?: number;
}

/** The application of an authorization request. A document is read over the network only here, for a person who is signed in. */
export async function clientOf(k: Kernel, id: string, src: ClientSource = {}): Promise<OAuthClient> {
  const unknown = () => new OAuthError('invalid_client', 'this application is not known here: let it register again');
  if (id.length > URI_MAX) throw unknown();
  const cimd = isDocumentId(id);
  if (!cimd && !DCR_ID.test(id)) throw unknown();
  const known = await inCore(k, async (q) => (await q(`select ${COLS}, coalesce(stale_at > now(), kind = 'dcr') as fresh from core.oauth_client where id = $1`, [id])).rows[0] as (OAuthClient & { fresh: boolean }) | undefined);
  if (known?.fresh) return known;
  if (!cimd) throw unknown();
  let doc: Awaited<ReturnType<typeof readJson>>;
  try {
    doc = await readJson(id, src.net ?? NET, src.timeoutMs);
  } catch (e) {
    if (e instanceof FetchRefused) throw new OAuthError('invalid_client', `the application’s description could not be used: ${e.message}`);
    throw e;
  }
  const j = doc.json as { client_id?: unknown; client_name?: unknown; client_secret?: unknown; token_endpoint_auth_method?: unknown } | null;
  if (!j || typeof j !== 'object' || j.client_id !== id) throw new OAuthError('invalid_client', 'the application’s description names another client_id');
  if (typeof j.client_name !== 'string' || !j.client_name.trim()) throw new OAuthError('invalid_client', 'the application’s description has no client_name');
  if ('client_secret' in j || (typeof j.token_endpoint_auth_method === 'string' && j.token_endpoint_auth_method.startsWith('client_secret'))) throw new OAuthError('invalid_client', 'an application described by a document cannot have a secret');
  const d = described(j);
  const keep = Math.min(Math.max(doc.maxAge ?? CACHE_S.dflt, CACHE_S.min), CACHE_S.max);
  await inCore(k, (q) =>
    q(
      `insert into core.oauth_client (id, kind, name, uri, redirect_uris, stale_at) values ($1, 'cimd', $2, $3, $4, now() + make_interval(secs => $5))
       on conflict (id) do update set name = excluded.name, uri = excluded.uri, redirect_uris = excluded.redirect_uris, stale_at = excluded.stale_at`,
      [id, d.name, d.uri, d.redirectUris, keep],
    ),
  );
  return { id, kind: 'cimd', ...d };
}
