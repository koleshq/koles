/**
 * OAuth 2.1 for MCP over HTTP (ADR 0024). This server is both sides: it owns `/mcp` and gives out the tokens for it.
 *   GET  /.well-known/oauth-protected-resource[/mcp]       RFC 9728
 *   GET  /.well-known/oauth-authorization-server           RFC 8414
 *   GET  /oauth/authorize                                  the web app's consent page (apps/web/src/authorize.tsx)
 *   POST /v1/oauth/authorize                               what that page shows: the application, the spaces, what may be allowed
 *   POST /v1/oauth/authorize/decision                      yes or no → the address to go to
 *   POST /oauth/token  /oauth/register  /oauth/revoke      for applications: no cookies, open to any origin
 *   GET  /v1/oauth/grants  DELETE /v1/oauth/grants/:id  GET /v1/space/oauth-grants
 */
import { randomUUID } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { z } from 'zod';
import type { DeviceSession } from '../auth.ts';
import { SCOPES, type Scope } from '../grant.ts';
import { KolesError, type Kernel } from '../kernel.ts';
import { RateLimit } from '../rate-limit.ts';
import { spacesOf } from '../spaces.ts';
import { apiPolicyOf, TOKEN_PROOF_MS, tokenHash } from '../tokens.ts';
import { clientOf, OAuthError, redirectAllowed, redirectTarget, registerClient, type ClientSource, type OAuthClient } from './clients.ts';
import { exchangeCode, isChallenge, listGrants, newSecret, refreshTokens, revokeToken, type TokenPair } from './grants.ts';

/** Requests from one address, and registrations of all of them together. */
export interface OAuthRate {
  registerPerIpPerHour: number;
  registerPerHour: number;
  tokenPerIpPerMinute: number;
  authorizePerPersonPerMinute: number;
}
export const OAUTH_RATE: OAuthRate = { registerPerIpPerHour: 60, registerPerHour: 600, tokenPerIpPerMinute: 300, authorizePerPersonPerMinute: 30 };

export interface OAuthOptions extends ClientSource {
  /** Absent — the defaults, null — none. */
  rate?: OAuthRate | null;
}

export interface OAuthDeps {
  now: () => number;
  clientIp(c: Context): string | null;
  signedIn(headers: Headers): Promise<DeviceSession>;
  /** Fails when the space is not theirs or wants a newer proof of who they are. */
  inSpace(headers: Headers, slug: string): Promise<{ tenantId: string; accountId: string; email: string; verifiedAt: number }>;
  /** False: the server cannot send a code to ask for. */
  canProve(): boolean;
  /** The demo account: it has no mailbox to confirm anything with. */
  isDemo(email: string): boolean;
}

/** https, or this machine: tokens never travel in the clear. */
export const oauthPossible = (publicUrl: string, loopback: boolean) => publicUrl.startsWith('https://') || loopback;

const SUPPORTED = [...SCOPES];
const BODY_MAX = 64 * 1024;
const text = (max: number) => z.string().max(max);
/** The query of `/oauth/authorize`, as the page passes it on. A parameter given twice is refused there. */
const Request = z.object({
  client_id: text(1000).min(1),
  redirect_uri: text(1000).min(1),
  response_type: text(100).optional(),
  code_challenge: text(200).optional(),
  code_challenge_method: text(20).optional(),
  scope: text(1000).optional(),
  state: text(2000).optional(),
  resource: text(1000).optional(),
});
type AuthorizeRequest = z.infer<typeof Request>;
const Decision = z.object({ request: Request, allow: z.boolean(), space: text(100).optional(), scopes: z.array(z.enum(SCOPES)).max(SCOPES.length).optional() });

const bodyOf = async <T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> => {
  const r = schema.safeParse(await c.req.json().catch(() => null));
  if (!r.success) throw new OAuthError('invalid_request', `the application’s request is wrong: ${r.error.issues[0]?.path.at(-1)?.toString() ?? 'body'}`);
  return r.data;
};
/** The page shows these to a person; they are not for the application. */
const shown = async (c: Context, fn: () => Promise<Response>): Promise<Response> => {
  c.header('cache-control', 'no-store');
  try {
    return await fn();
  } catch (e) {
    if (e instanceof OAuthError) return c.json({ error: { code: 'bad_input', message: e.message, details: { oauth: e.code } } }, 400);
    throw e;
  }
};
/** Answers in the words of RFC 6749 §5.2 instead of this API's own. */
const told = async (c: Context, fn: () => Promise<Response>): Promise<Response> => {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof OAuthError) return c.json({ error: e.code, error_description: e.message }, e.status);
    throw e;
  }
};
const slow = (c: Context, wait: number) => {
  if (!wait) return;
  c.header('retry-after', String(wait));
  throw new OAuthError('temporarily_unavailable', `too many requests: try again in ${wait} s`, 429);
};
const form = async (c: Context): Promise<(name: string) => string | undefined> => {
  if (!/^application\/x-www-form-urlencoded\b/i.test(c.req.header('content-type') ?? '')) throw new OAuthError('invalid_request', 'the body must be application/x-www-form-urlencoded');
  const p = new URLSearchParams(await c.req.text());
  for (const name of new Set(p.keys())) if (p.getAll(name).length > 1) throw new OAuthError('invalid_request', `${name.slice(0, 50)} is given twice`);
  return (name) => p.get(name) ?? undefined;
};
const answer = (c: Context, t: TokenPair) => c.json({ access_token: t.access, token_type: 'Bearer', expires_in: t.expiresIn, refresh_token: t.refresh, scope: t.scopes.join(' ') }, 200, { pragma: 'no-cache' });

export function mountOAuth(app: Hono<any>, k: Kernel, opts: OAuthOptions, deps: OAuthDeps) {
  const issuer = k.publicUrl;
  const resource = `${issuer}/mcp`;
  const metadataUrl = `${issuer}/.well-known/oauth-protected-resource/mcp`;
  const rate = opts.rate === undefined ? OAUTH_RATE : opts.rate;
  const limit = (max: number, ms: number) => (rate ? new RateLimit(max, ms, deps.now) : null);
  const registerIp = limit(rate?.registerPerIpPerHour ?? 0, 3_600_000);
  const registerAll = limit(rate?.registerPerHour ?? 0, 3_600_000);
  const tokenIp = limit(rate?.tokenPerIpPerMinute ?? 0, 60_000);
  const authorizeWho = limit(rate?.authorizePerPersonPerMinute ?? 0, 60_000);

  /** RFC 8707: absent — the only address there is; anything else than it is refused. */
  function audience(asked: string | undefined): string {
    if (asked === undefined || asked === '') return resource;
    const u = URL.canParse(asked) && !asked.includes('#') ? new URL(asked) : null;
    if (u?.href.replace(/\/$/, '') !== resource) throw new OAuthError('invalid_target', `this server gives access to ${resource} only`);
    return resource;
  }

  /* ---------------------------------------------------------------- metadata */

  const open = { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=300' };
  const protectedResource = {
    resource,
    authorization_servers: [issuer],
    scopes_supported: SUPPORTED,
    bearer_methods_supported: ['header'],
    resource_name: 'Koles',
  };
  const server = {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    scopes_supported: SUPPORTED,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  };
  for (const p of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) app.get(p, (c) => c.json(protectedResource, 200, open));
  app.get('/.well-known/oauth-authorization-server', (c) => c.json(server, 200, open));

  /* ---------------------------------------------------------------- the consent page */

  /** Where the person's browser goes next; `iss` says who answered (RFC 9207). */
  const back = (r: AuthorizeRequest, params: Record<string, string>) => {
    const u = new URL(r.redirect_uri);
    for (const [name, v] of Object.entries({ ...params, ...(r.state !== undefined && { state: r.state }), iss: issuer })) u.searchParams.set(name, v);
    return u.href;
  };

  /** The application and its address first: until both are known, nothing is sent anywhere. */
  async function requested(r: AuthorizeRequest): Promise<{ client: OAuthClient; problem: OAuthError | null }> {
    const client = await clientOf(k, r.client_id, opts);
    if (!redirectAllowed(r.redirect_uri, client.redirectUris)) throw new OAuthError('invalid_request', 'the application asked to send the answer to an address it did not register');
    try {
      if (r.response_type !== 'code') throw new OAuthError('unsupported_response_type', 'only response_type=code is supported');
      if (r.code_challenge_method !== 'S256' || !isChallenge(r.code_challenge ?? '')) throw new OAuthError('invalid_request', 'PKCE with code_challenge_method=S256 is required');
      audience(r.resource);
      return { client, problem: null };
    } catch (e) {
      if (e instanceof OAuthError) return { client, problem: e };
      throw e;
    }
  }

  app.post('/v1/oauth/authorize', (c) =>
    shown(c, async () => {
      const me = await deps.signedIn(c.req.raw.headers);
      const wait = authorizeWho?.take(me.accountId);
      if (wait) throw new KolesError('rate_limited', `too many requests: try again in ${wait} s`, { retryAfter: wait });
      const r = await bodyOf(c, Request);
      const { client, problem } = await requested(r);
      const about = { name: client.name, uri: client.uri, target: redirectTarget(r.redirect_uri), documented: client.kind === 'cimd' ? new URL(client.id).host : null };
      if (problem) return c.json({ client: about, problem: { message: problem.message, redirect: back(r, { error: problem.code, error_description: problem.message }) } });
      const asked = new Set((r.scope ?? 'read write').split(/\s+/));
      const spaces = await Promise.all(
        (await spacesOf(k, me.accountId)).map(async (s) => {
          const base = { slug: s.slug, name: s.name, kind: s.kind, role: s.role };
          if (s.role === 'guest') return { ...base, no: 'guest' as const, scopes: [] as Scope[] };
          const p = await apiPolicyOf(k, s.id, me.accountId);
          return { ...base, no: p.enabled ? null : ('off' as const), scopes: p.maxScopes, days: p.maxDays };
        }),
      );
      return c.json({ client: about, account: { id: me.accountId, email: me.email, name: me.name }, asked: SCOPES.filter((s) => asked.has(s)), spaces, problem: null });
    }),
  );

  app.post('/v1/oauth/authorize/decision', (c) =>
    shown(c, async () => {
      const me = await deps.signedIn(c.req.raw.headers);
      const d = await bodyOf(c, Decision);
      const { client, problem } = await requested(d.request);
      if (problem) throw problem;
      if (!d.allow) return c.json({ redirect: back(d.request, { error: 'access_denied', error_description: 'the person did not allow it' }) });
      if (!d.space || !d.scopes?.length) throw new KolesError('bad_input', 'choose a space and what the application may do');
      // exactly the account the page showed: another one signed in on this device never steps in for it
      const headers = new Headers(c.req.raw.headers);
      headers.set('x-koles-account', me.accountId);
      const s = await deps.inSpace(headers, d.space);
      const demo = deps.isDemo(s.email);
      if (!demo && deps.canProve() && deps.now() - s.verifiedAt > TOKEN_PROOF_MS) throw new KolesError('reauth_required', 'confirm it is you: enter the code we email you', { accountId: s.accountId, email: s.email });
      const code = newSecret('code');
      await k.execute({
        tenantId: s.tenantId,
        actorId: s.accountId,
        source: 'ui',
        command: 'core.oauth.grant',
        input: {
          id: randomUUID(),
          clientId: client.id,
          clientName: client.name,
          target: redirectTarget(d.request.redirect_uri).host,
          scopes: d.scopes,
          resource,
          redirectUri: d.request.redirect_uri,
          challenge: d.request.code_challenge,
          codeHash: tokenHash(code),
          quiet: demo,
        },
      });
      return c.json({ redirect: back(d.request, { code }) });
    }),
  );

  /* ---------------------------------------------------------------- applications */

  app.use('/oauth/*', async (c, next) => {
    await next();
    c.header('cache-control', 'no-store');
  });
  for (const p of ['/oauth/token', '/oauth/register', '/oauth/revoke']) {
    app.use(p, cors({ origin: '*', allowMethods: ['POST'], allowHeaders: ['content-type', 'mcp-protocol-version'], maxAge: 600 }));
    app.use(p, bodyLimit({ maxSize: BODY_MAX, onError: (c) => c.json({ error: 'invalid_request', error_description: 'the request is too large' }, 413) }));
  }

  app.post('/oauth/token', (c) =>
    told(c, async () => {
      slow(c, tokenIp?.take(deps.clientIp(c) ?? 'unknown') ?? 0);
      const f = await form(c);
      const need = (name: string) => {
        const v = f(name);
        if (!v) throw new OAuthError('invalid_request', `${name} is required`);
        return v;
      };
      const type = need('grant_type');
      if (type === 'authorization_code') return answer(c, await exchangeCode(k, { clientId: need('client_id'), code: need('code'), verifier: need('code_verifier'), redirectUri: f('redirect_uri'), resource: audience(f('resource')) }));
      if (type === 'refresh_token') return answer(c, await refreshTokens(k, { clientId: need('client_id'), refresh: need('refresh_token'), resource: audience(f('resource')) }));
      throw new OAuthError('unsupported_grant_type', 'only authorization_code and refresh_token are supported');
    }),
  );

  app.post('/oauth/register', (c) =>
    told(c, async () => {
      slow(c, registerIp?.take(deps.clientIp(c) ?? 'unknown') || registerAll?.take('all') || 0);
      const a = await registerClient(k, await c.req.json().catch(() => null));
      return c.json(
        {
          client_id: a.id,
          client_id_issued_at: a.issuedAt,
          client_name: a.name,
          ...(a.uri && { client_uri: a.uri }),
          redirect_uris: a.redirectUris,
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        },
        201,
      );
    }),
  );

  app.post('/oauth/revoke', (c) =>
    told(c, async () => {
      slow(c, tokenIp?.take(deps.clientIp(c) ?? 'unknown') ?? 0);
      const f = await form(c);
      const token = f('token');
      if (!token) throw new OAuthError('invalid_request', 'token is required');
      await revokeToken(k, token, f('client_id'));
      return c.body(null, 200);
    }),
  );
  app.all('/oauth/:p{token|register|revoke}', (c) => c.json({ error: 'invalid_request', error_description: 'POST only' }, 405, { allow: 'POST' }));

  return {
    resource,
    /** The `WWW-Authenticate` of a refusal: where to ask for access and for what (RFC 9728 §5.1, RFC 6750 §3). */
    challenge: (o: { error?: 'invalid_token' | 'insufficient_scope'; scope?: readonly Scope[] } = {}) => {
      return `Bearer ${o.error ? `error="${o.error}", ` : ''}resource_metadata="${metadataUrl}", scope="${(o.scope ?? ['read', 'write']).join(' ')}"`;
    },
    list: (tenantId: string, actorId: string, all?: boolean) => listGrants(k, tenantId, actorId, all),
  };
}
export type OAuth = ReturnType<typeof mountOAuth>;
