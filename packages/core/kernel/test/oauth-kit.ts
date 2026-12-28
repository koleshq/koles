/** OAuth as an application meets it: register, send the person to the consent page, exchange the code. */
import { createHash, randomBytes } from 'node:crypto';
import type { Jar, client } from './harness.ts';

type Web = ReturnType<typeof client>;
export const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

export const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

/** A form to one of the endpoints for applications; no cookies, no Origin. */
export async function form(web: Web, path: string, fields: Record<string, string>): Promise<{ status: number; body: any; headers: Headers }> {
  const r = await web.http.app.request(path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null, headers: r.headers };
}

export async function register(web: Web, meta: Record<string, unknown> = {}): Promise<{ status: number; body: any }> {
  const r = await web.http.app.request('/oauth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: [REDIRECT], ...meta }) });
  return { status: r.status, body: await r.json() };
}

export const request = (clientId: string, challenge: string, more: Record<string, string | undefined> = {}) => ({
  client_id: clientId,
  redirect_uri: REDIRECT,
  response_type: 'code',
  code_challenge: challenge,
  code_challenge_method: 'S256',
  state: 'st-1',
  scope: 'read write',
  resource: `${ORIGIN}/mcp`,
  ...more,
});
export const ORIGIN = 'http://localhost:5210';

/** The person says yes; the parameters the application gets back. */
export async function allow(web: Web, jar: Jar, req: Record<string, unknown>, space = 'acme', scopes = ['read', 'write']): Promise<URLSearchParams> {
  const r = await web.json(jar, 'POST', '/v1/oauth/authorize/decision', { request: req, allow: true, space, scopes });
  if (r.status !== 200) throw new Error(`decision ${r.status}: ${JSON.stringify(r.body)}`);
  return new URL(r.body.redirect).searchParams;
}

export interface Connected {
  clientId: string;
  access: string;
  refresh: string;
  scope: string;
}
/** The whole way. */
export async function connect(web: Web, jar: Jar, o: { space?: string; scopes?: string[] } = {}): Promise<Connected> {
  const clientId = (await register(web)).body.client_id as string;
  const p = pkce();
  const back = await allow(web, jar, request(clientId, p.challenge), o.space, o.scopes);
  const t = await form(web, '/oauth/token', { grant_type: 'authorization_code', client_id: clientId, code: back.get('code')!, redirect_uri: REDIRECT, code_verifier: p.verifier, resource: `${ORIGIN}/mcp` });
  if (t.status !== 200) throw new Error(`token ${t.status}: ${JSON.stringify(t.body)}`);
  return { clientId, access: t.body.access_token, refresh: t.body.refresh_token, scope: t.body.scope };
}
