/**
 * OAuth 2.1 for MCP (ADR 0024) as an application and a person meet it: discovery, registration, consent, PKCE, one address,
 * one space, rotation, revocation — next to personal tokens, which work as they did.
 */
import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHttp, DEV, DEV_EMAIL, DevMailer, isSecret, newSecret, tokenHash, verifies, type Net } from '../src/index.ts';
import { boot, client, type Jar } from './harness.ts';
import { agent, makeToken, post, rpc } from './mcp-kit.ts';
import { allow, connect, form, ORIGIN, pkce, REDIRECT, register, request } from './oauth-kit.ts';
import probe from './probe/probe.ts';

let sys: Awaited<ReturnType<typeof boot>>;
let web: ReturnType<typeof client>;
let alex: Jar;
let maria: Jar;
const RESOURCE = `${ORIGIN}/mcp`;
const META = `${ORIGIN}/.well-known/oauth-protected-resource/mcp`;

beforeAll(async () => {
  sys = await boot('koles_test_oauth', [probe], { events: false });
  web = client(sys.k);
  [alex, maria] = [await web.signIn(DEV_EMAIL.alex), await web.signIn(DEV_EMAIL.maria)];
});
afterAll(async () => {
  await web.close();
  await sys.close();
});
const status = async (token: string) => (await post(web, token, 'tools/list')).status;
const page = (jar: Jar | null, req: Record<string, unknown>) => web.json(jar, 'POST', '/v1/oauth/authorize', req);
const refresh = (c: { clientId: string; refresh: string }, more: Record<string, string> = {}) => form(web, '/oauth/token', { grant_type: 'refresh_token', client_id: c.clientId, refresh_token: c.refresh, ...more });

const serving = (body: unknown, ips = ['93.184.216.34']) => {
  const seen = { reads: 0, body };
  const net: Net = {
    lookup: async () => ips.map((address) => ({ address, family: 4 })),
    get: async () => (seen.reads++, Object.assign(Readable.from([Buffer.from(JSON.stringify(seen.body))]), { statusCode: 200, headers: { 'content-type': 'application/json' } }) as unknown as IncomingMessage),
  };
  return { seen, w: client(sys.k, { oauth: { net } }) };
};
const askAs = async (id: string, body: unknown, ips?: string[]) => {
  const { w } = serving(body, ips);
  try {
    return await w.json(alex, 'POST', '/v1/oauth/authorize', request(id, pkce().challenge));
  } finally {
    await w.close();
  }
};
const enter = (w: ReturnType<typeof client>, email: string, password: string) => w.call(null, 'POST', '/v1/demo/sign-in', { email, password });

describe('discovery', () => {
  it('a request without a token is told where to ask; one with a bad token — that it is bad', async () => {
    const none = await post(web, null, 'tools/list');
    expect([none.status, none.headers.get('www-authenticate')]).toEqual([401, `Bearer resource_metadata="${META}", scope="read write"`]);
    expect((await web.http.app.request('/mcp')).status).toBe(401);
    for (const bad of ['koles_pat_x', newSecret('access')]) {
      const r = await post(web, bad, 'tools/list');
      expect([r.status, r.headers.get('www-authenticate')]).toEqual([401, `Bearer error="invalid_token", resource_metadata="${META}", scope="read write"`]);
    }
  });

  it('RFC 9728 at both addresses, RFC 8414 at the root', async () => {
    for (const p of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
      const r = await web.http.app.request(p);
      expect([r.status, r.headers.get('access-control-allow-origin')]).toEqual([200, '*']);
      expect(await r.json()).toMatchObject({ resource: RESOURCE, authorization_servers: [ORIGIN], bearer_methods_supported: ['header'], scopes_supported: ['read', 'write', 'delete', 'admin'] });
    }
    expect(await (await web.http.app.request('/.well-known/oauth-authorization-server')).json()).toEqual({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/authorize`,
      token_endpoint: `${ORIGIN}/oauth/token`,
      registration_endpoint: `${ORIGIN}/oauth/register`,
      revocation_endpoint: `${ORIGIN}/oauth/revoke`,
      scopes_supported: ['read', 'write', 'delete', 'admin'],
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint_auth_methods_supported: ['none'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
    for (const p of ['/.well-known/openid-configuration', '/.well-known/x']) expect((await web.http.app.request(p)).status).toBe(404);
  });

  it('switched off, or without https on another machine: only personal tokens, as before', async () => {
    const off = client(sys.k, { oauth: null });
    expect((await off.http.app.request('/.well-known/oauth-protected-resource/mcp')).status).toBe(404);
    expect((await post(off, null, 'tools/list')).headers.get('www-authenticate')).toBe('Bearer');
    expect((await form(off, '/oauth/token', { grant_type: 'refresh_token' })).status).toBe(404);
    expect((await post(off, (await connect(web, alex)).access, 'tools/list')).status).toBe(401);
    expect((await post(off, (await makeToken(web, alex, 'acme')).token, 'tools/list')).status).toBe(200);
    await off.close();
    const plain = createHttp(Object.assign(Object.create(Object.getPrototypeOf(sys.k) as object), sys.k, { publicUrl: 'http://koles.example.com' }) as typeof sys.k, null, {});
    expect((await plain.app.request('/.well-known/oauth-authorization-server')).status).toBe(404);
    await plain.close();
  });
});

describe('registration (RFC 7591)', () => {
  it('gives a public client: no secret, whatever it asked for', async () => {
    const r = await register(web, { token_endpoint_auth_method: 'client_secret_post', client_name: 'Clau\u0000de\n' });
    expect(r).toMatchObject({ status: 201, body: { client_name: expect.stringMatching(/^Clau de$/), redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'] } });
    expect(r.body.client_id).toMatch(/^koles_app_/);
    expect(JSON.stringify(r.body)).not.toContain('secret"');
  });

  it('refuses dangerous addresses and what is not supported', async () => {
    for (const uri of ['http://example.com/cb', 'javascript:alert(1)', 'https://a.com/cb#f', 'data:text/html,x']) expect(await register(web, { redirect_uris: [uri] })).toMatchObject({ status: 400, body: { error: 'invalid_redirect_uri' } });
    for (const m of [{ redirect_uris: [] }, { redirect_uris: Array.from({ length: 11 }, (_, i) => `https://a.com/${i}`) }, { grant_types: ['client_credentials'] }, { response_types: ['token'] }, { redirect_uris: 'x' }]) expect(await register(web, m)).toMatchObject({ status: 400, body: { error: 'invalid_client_metadata' } });
  });

  it('is limited per address and in all', async () => {
    let now = Date.now();
    const w = client(sys.k, { now: () => now, oauth: { rate: { registerPerIpPerHour: 3, registerPerHour: 100, tokenPerIpPerMinute: 2, authorizePerPersonPerMinute: 1 } } });
    for (let i = 0; i < 3; i++) expect((await register(w)).status).toBe(201);
    expect((await register(w)).status).toBe(429);
    now += 3_600_001;
    expect((await register(w)).status).toBe(201);
    for (let i = 0; i < 2; i++) expect((await form(w, '/oauth/token', {})).status).toBe(400);
    const slow = await form(w, '/oauth/token', {});
    expect([slow.status, slow.headers.get('retry-after')]).toEqual([429, '60']);
    await w.close();
  });

  it('answers other origins (it knows no cookies); the API itself still does not', async () => {
    const pre = await web.http.app.request('/oauth/register', { method: 'OPTIONS', headers: { origin: 'https://inspector.example', 'access-control-request-method': 'POST' } });
    expect([pre.status, pre.headers.get('access-control-allow-origin')]).toEqual([204, '*']);
    const evil = await web.json(alex, 'POST', '/v1/oauth/authorize/decision', {}, undefined, { origin: 'https://evil.example' });
    expect(evil.status).toBe(403);
    expect((await web.http.app.request('/oauth/token')).status).toBe(405);
  });
});

describe('a description at the application’s own address (CIMD)', () => {
  const ID = 'https://app.example.com/oauth/client.json';
  const doc = (more: Record<string, unknown> = {}) => ({ client_id: ID, client_name: 'Example App', redirect_uris: [REDIRECT, 'http://localhost/cb'], ...more });

  it('is read once for a signed-in person, cached, and works like a registered one', async () => {
    const { seen, w } = serving(doc());
    const p = pkce();
    const req = request(ID, p.challenge, { redirect_uri: 'http://localhost:49152/cb' });
    expect((await w.json(null, 'POST', '/v1/oauth/authorize', req)).status).toBe(401);
    expect(seen.reads).toBe(0);
    const r = await w.json(alex, 'POST', '/v1/oauth/authorize', req);
    expect(r).toMatchObject({ status: 200, body: { problem: null, client: { name: 'Example App', documented: 'app.example.com', target: { kind: 'device', host: 'localhost' } } } });
    const code = (await allow(w, alex, req)).get('code')!;
    expect(seen.reads).toBe(1);
    expect((await form(w, '/oauth/token', { grant_type: 'authorization_code', client_id: ID, code, redirect_uri: 'http://localhost:49152/cb', code_verifier: p.verifier })).status).toBe(200);
    await sys.admin.query(`update core.oauth_client set stale_at = now() - interval '1 second' where id = $1`, [ID]);
    seen.body = doc({ redirect_uris: ['https://moved.example.com/cb'] });
    expect((await w.json(alex, 'POST', '/v1/oauth/authorize', req)).body.error.message).toMatch(/did not register/);
    expect(seen.reads).toBe(2);
    await w.close();
  });

  it('another client_id inside, no name, a secret, a private address: refused', async () => {
    const other = 'https://app.example.com/oauth/other.json';
    for (const [body, ips] of [[doc()], [{ ...doc(), client_id: other, client_name: '' }], [{ ...doc(), client_id: other, client_secret: 'x' }], [{ ...doc(), client_id: other }, ['169.254.169.254']]] as Array<[unknown, string[]?]>) {
      expect(await askAs(other, body, ips)).toMatchObject({ status: 400, body: { error: { details: { oauth: 'invalid_client' } } } });
    }
    for (const id of ['https://app.example.com/', 'https://127.0.0.1/c', 'http://app.example.com/c', 'https://app.example.com/a/../c', 'koles_app_nope']) expect((await askAs(id, doc())).status, id).toBe(400);
  });
});

describe('the consent page', () => {
  it('shows who asks, where the answer goes, the person’s spaces with what each allows', async () => {
    const id = (await register(web)).body.client_id;
    const r = await page(alex, request(id, pkce().challenge, { scope: 'read delete unknown' }));
    expect(r.body).toMatchObject({ client: { name: 'Claude', documented: null, target: { kind: 'site', host: 'claude.ai' } }, account: { email: DEV_EMAIL.alex }, asked: ['read', 'delete'], problem: null });
    expect(r.body.spaces.find((s: { slug: string }) => s.slug === 'acme')).toMatchObject({ no: null, role: 'owner', scopes: ['read', 'write', 'delete', 'admin'], days: 90 });
    expect((await page(null, request(id, pkce().challenge))).status).toBe(401);
  });

  it('an unknown application or address goes nowhere; any other mistake may go back to the application', async () => {
    const id = (await register(web)).body.client_id;
    const c = pkce().challenge;
    for (const more of [{ client_id: 'koles_app_AAAAAAAAAAAAAAAAAAAAAA' }, { redirect_uri: 'https://evil.example/cb' }]) {
      const r = await page(alex, request(id, c, more));
      expect(r.status).toBe(400);
      expect(JSON.stringify(r.body)).not.toContain('redirect":');
    }
    for (const [more, error] of [
      [{ response_type: 'token' }, 'unsupported_response_type'],
      [{ code_challenge: undefined }, 'invalid_request'],
      [{ code_challenge_method: 'plain' }, 'invalid_request'],
      [{ code_challenge_method: undefined }, 'invalid_request'],
      [{ resource: 'https://other.example/mcp' }, 'invalid_target'],
      [{ resource: `${ORIGIN}/v1` }, 'invalid_target'],
      [{ resource: `${ORIGIN}/mcp#x` }, 'invalid_target'],
    ] as Array<[Record<string, string | undefined>, string]>) {
      const r = await page(alex, request(id, c, more));
      const back = new URL(r.body.problem.redirect);
      expect([back.origin + back.pathname, back.searchParams.get('error'), back.searchParams.get('state'), back.searchParams.get('iss')], error).toEqual([REDIRECT, error, 'st-1', ORIGIN]);
      expect((await web.json(alex, 'POST', '/v1/oauth/authorize/decision', { request: request(id, c, more), allow: true, space: 'acme', scopes: ['read'] })).status).toBe(400);
    }
  });

  it('no: access_denied; yes needs a sign-in of the last 24 hours, a space of theirs and what it allows', async () => {
    const id = (await register(web)).body.client_id;
    const req = request(id, pkce().challenge);
    const decide = (jar: Jar, body: Record<string, unknown>, w = web) => w.json(jar, 'POST', '/v1/oauth/authorize/decision', { request: req, allow: true, space: 'acme', scopes: ['read'], ...body });
    const no = new URL((await decide(alex, { allow: false })).body.redirect).searchParams;
    expect([no.get('error'), no.get('code')]).toEqual(['access_denied', null]);
    expect(await decide(alex, { space: 'no-such-space' })).toMatchObject({ status: 403 });
    expect(await decide(alex, { scopes: [] })).toMatchObject({ status: 400 });
    const later = client(sys.k, { now: () => Date.now() + 25 * 3_600_000 });
    expect(await decide(alex, {}, later)).toMatchObject({ status: 401, body: { error: { code: 'reauth_required', details: { email: DEV_EMAIL.alex } } } });
    await later.close();
    await web.json(alex, 'PUT', '/v1/space/api-policy', { maxScopes: ['read'] }, 'acme');
    expect(await decide(alex, { scopes: ['read', 'write'] })).toMatchObject({ status: 403 });
    await web.json(alex, 'PUT', '/v1/space/api-policy', { enabled: false }, 'acme');
    expect(await decide(alex, {})).toMatchObject({ status: 403 });
    expect((await page(alex, req)).body.spaces.find((s: { slug: string }) => s.slug === 'acme').no).toBe('off');
    await web.json(alex, 'PUT', '/v1/space/api-policy', { enabled: true, maxScopes: ['read', 'write', 'delete', 'admin'] }, 'acme');
  });

  it('writes a letter to the person; the bus and the audit keep no secret', async () => {
    const id = (await register(web)).body.client_id;
    const code = (await allow(web, alex, request(id, pkce().challenge))).get('code')!;
    const letter = (sys.k.mailer as DevMailer).inbox(DEV_EMAIL.alex).at(-1) ?? { subject: '', text: '' };
    const all = (sys.k.mailer as DevMailer).inbox(DEV_EMAIL.alex).map((m) => m.subject);
    expect(all).toContain('An application was connected to your Koles account');
    expect(JSON.stringify(letter)).not.toContain(code);
    const audit = (await sys.admin.query(`select input::text as t from core.audit_log where command = 'core.oauth.grant'`)).rows.map((r) => r.t).join();
    expect(audit).toContain('Claude');
    expect(audit).not.toContain(tokenHash(code));
    // nor can anyone run the command around its endpoint
    expect((await web.json(alex, 'POST', '/v1/commands/core.oauth.grant', { input: {} }, 'acme')).status).toBe(404);
  });
});

describe('codes and PKCE', () => {
  it('S256 of RFC 7636', () => {
    expect(verifies('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk', 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')).toBe(true);
    expect(verifies('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXK', 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')).toBe(false);
    expect(verifies('short', 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')).toBe(false);
    expect(isSecret('access', newSecret('refresh'))).toBe(false);
  });

  it('a code works once, in time, for its application, its address, its verifier and this server', async () => {
    const id = (await register(web)).body.client_id;
    const other = (await register(web)).body.client_id;
    const p = pkce();
    const code = (await allow(web, alex, request(id, p.challenge))).get('code')!;
    const good = { grant_type: 'authorization_code', client_id: id, code, redirect_uri: REDIRECT, code_verifier: p.verifier, resource: RESOURCE };
    const { code_verifier: _v, ...without } = good;
    expect(await form(web, '/oauth/token', without)).toMatchObject({ status: 400, body: { error: 'invalid_request' } });
    for (const [bad, error] of [
      [{ code_verifier: pkce().verifier }, 'invalid_grant'],
      [{ client_id: other }, 'invalid_grant'],
      [{ redirect_uri: 'https://claude.ai/other' }, 'invalid_grant'],
      [{ code: newSecret('code') }, 'invalid_grant'],
      [{ resource: 'https://other.example/mcp' }, 'invalid_target'],
      [{ grant_type: 'password' }, 'unsupported_grant_type'],
    ] as Array<[Record<string, string>, string]>) expect(await form(web, '/oauth/token', { ...good, ...bad }), error).toMatchObject({ status: 400, body: { error } });
    const ok = await form(web, '/oauth/token', good);
    expect(ok).toMatchObject({ status: 200, body: { token_type: 'Bearer', expires_in: 1800, scope: 'read write' } });
    expect(ok.headers.get('cache-control')).toBe('no-store');
    expect(await status(ok.body.access_token)).toBe(200);
    // seen again: someone else has it, so everything it gave is over
    expect((await form(web, '/oauth/token', good)).body.error).toBe('invalid_grant');
    expect(await status(ok.body.access_token)).toBe(401);
    expect((await refresh({ clientId: id, refresh: ok.body.refresh_token })).body.error).toBe('invalid_grant');

    const late = (await allow(web, alex, request(id, p.challenge))).get('code')!;
    await sys.admin.query(`update core.oauth_token set expires_at = now() where hash = $1`, [tokenHash(late)]);
    expect((await form(web, '/oauth/token', { ...good, code: late })).body.error).toBe('invalid_grant');
  });

  it('JSON and doubled parameters are refused as the specification says', async () => {
    const j = await web.http.app.request('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect([j.status, (await j.json()).error]).toEqual([400, 'invalid_request']);
    const d = await web.http.app.request('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'grant_type=refresh_token&grant_type=refresh_token' });
    expect(d.status).toBe(400);
  });
});

describe('tokens', () => {
  it('only hashes are kept', async () => {
    const c = await connect(web, alex);
    const db = JSON.stringify([(await sys.admin.query(`select * from core.oauth_token`)).rows, (await sys.admin.query(`select * from core.oauth_grant`)).rows]);
    expect(db).toContain(tokenHash(c.access));
    for (const t of [c.access, c.refresh]) expect(db).not.toContain(t);
  });

  it('one person, one space: the token opens the space that was chosen and nothing else', async () => {
    expect((await web.json(alex, 'POST', '/v1/spaces', { name: 'Second' })).status).toBeLessThan(300);
    await sys.k.setEnabled((await sys.admin.query(`select id from core.tenant where slug = 'second'`)).rows[0].id, DEV.alex, 'probe', true);
    const [a, p, m] = [await connect(web, alex), await connect(web, alex, { space: 'second' }), await connect(web, maria)];
    expect((await agent(web, a.access).context()).space.slug).toBe('acme');
    expect((await agent(web, p.access).context()).space.slug).toBe('second');
    expect((await agent(web, m.access).context()).me.id).toBe(DEV.maria);
    const made = await agent(web, a.access).execute('probe.item.create', { title: 'only acme' });
    expect((await agent(web, p.access).query({ op: 'get', ids: [made.result.id] })).missing).toEqual([made.result.id]);
    const forged = await post(web, p.access, 'tools/call', { name: 'koles_query', arguments: { op: 'get', ids: [made.result.id] } }, { 'x-koles-space': 'acme' });
    expect(JSON.stringify(await rpc(forged))).not.toContain('only acme');
    // the API of the web app does not take it
    expect((await web.http.app.request('/v1/me', { headers: { authorization: `Bearer ${a.access}`, 'x-koles-space': 'acme' } })).status).toBe(401);
  });

  it('refresh rotates; the old one within seconds is a lost answer, later it is a theft and ends everything', async () => {
    const c = await connect(web, alex);
    const next = await refresh(c, { resource: RESOURCE });
    expect(next.status).toBe(200);
    expect(next.body.refresh_token).not.toBe(c.refresh);
    expect(await status(next.body.access_token)).toBe(200);
    expect((await refresh(c)).status).toBe(200);
    expect((await refresh({ ...c, clientId: (await register(web)).body.client_id })).body.error).toBe('invalid_grant');
    expect((await refresh({ ...c, refresh: next.body.refresh_token }, { resource: 'https://other.example' })).body.error).toBe('invalid_target');
    await sys.admin.query(`update core.oauth_token set used_at = now() - interval '1 minute' where hash = $1`, [tokenHash(c.refresh)]);
    expect((await refresh(c)).body.error).toBe('invalid_grant');
    expect(await status(next.body.access_token)).toBe(401);
    expect((await refresh({ ...c, refresh: next.body.refresh_token })).body.error).toBe('invalid_grant');
  });

  it('two refreshes at the same moment both work', async () => {
    const c = await connect(web, alex);
    expect((await Promise.all([refresh(c), refresh(c)])).map((r) => r.status)).toEqual([200, 200]);
  });

  it('an access token runs out by itself; a refresh token is not an access token', async () => {
    const c = await connect(web, alex);
    expect(await status(c.refresh)).toBe(401);
    await sys.admin.query(`update core.oauth_token set expires_at = now() where hash = $1`, [tokenHash(c.access)]);
    expect(await status(c.access)).toBe(401);
    expect((await refresh(c)).status).toBe(200);
  });

  it('a grant for another address opens nothing here', async () => {
    const c = await connect(web, alex);
    await sys.admin.query(`update core.oauth_grant set resource = 'https://other.example/mcp' where id = (select grant_id from core.oauth_token where hash = $1)`, [tokenHash(c.access)]);
    expect(await status(c.access)).toBe(401);
    expect((await refresh(c)).body.error).toBe('invalid_target');
  });

  it('expired tokens and requests without one never lock an address out', async () => {
    const c = await connect(web, alex);
    await sys.admin.query(`update core.oauth_token set expires_at = now() where hash = $1`, [tokenHash(c.access)]);
    const w = client(sys.k);
    for (let i = 0; i < 40; i++) expect((await post(w, i % 2 ? c.access : null, 'tools/list')).status).toBe(401);
    expect((await post(w, 'koles_pat_wrong', 'tools/list')).status).toBe(401);
    await w.close();
  });
});

describe('the end of access', () => {
  it('RFC 7009: any of its tokens ends the grant at once; an unknown one says nothing', async () => {
    for (const which of ['access', 'refresh'] as const) {
      const c = await connect(web, alex);
      expect((await form(web, '/oauth/revoke', { token: c[which], client_id: (await register(web)).body.client_id })).status).toBe(200);
      expect(await status(c.access)).toBe(200);
      expect((await form(web, '/oauth/revoke', { token: c[which], client_id: c.clientId })).status).toBe(200);
      expect(await status(c.access)).toBe(401);
      expect((await refresh(c)).body.error).toBe('invalid_grant');
    }
    expect((await form(web, '/oauth/revoke', { token: 'nothing' })).status).toBe(200);
  });

  it('the person and an owner see and disconnect; another member does not', async () => {
    const c = await connect(web, alex);
    const m = await connect(web, maria);
    const mine = (await web.json(maria, 'GET', '/v1/oauth/grants', undefined, 'acme')).body.grants;
    expect(mine.map((g: { accountId: string }) => g.accountId)).toEqual(expect.arrayContaining([DEV.maria]));
    expect(mine.every((g: { accountId: string }) => g.accountId === DEV.maria)).toBe(true);
    const alexs = (await web.json(alex, 'GET', '/v1/oauth/grants', undefined, 'acme')).body.grants[0];
    expect((await web.json(maria, 'DELETE', `/v1/oauth/grants/${alexs.id}`, undefined, 'acme')).status).toBe(404);
    expect((await web.json(maria, 'GET', '/v1/space/oauth-grants', undefined, 'acme')).status).toBe(403);
    const all = (await web.json(alex, 'GET', '/v1/space/oauth-grants', undefined, 'acme')).body.grants;
    for (const g of all.filter((x: { accountId: string }) => x.accountId === DEV.maria)) expect((await web.json(alex, 'DELETE', `/v1/oauth/grants/${g.id}`, undefined, 'acme')).status).toBe(200);
    expect([await status(c.access), await status(m.access)]).toEqual([200, 401]);
  });

  it('a guest, a person who left, API access turned off, a shorter policy: over at once', async () => {
    const m = await connect(web, maria);
    const role = (r: string) => sys.admin.query(`update core.membership set role = $1 where tenant_id = $2 and account_id = $3`, [r, DEV.acme, DEV.maria]);
    await role('guest');
    expect([await status(m.access), (await refresh(m)).body.error]).toEqual([401, 'invalid_grant']);
    await role('member');
    expect(await status(m.access)).toBe(200);
    await web.json(alex, 'PUT', '/v1/space/api-policy', { enabled: false }, 'acme');
    expect([await status(m.access), (await refresh(m)).status]).toEqual([401, 400]);
    await web.json(alex, 'PUT', '/v1/space/api-policy', { enabled: true, maxScopes: ['read'] }, 'acme');
    expect((await agent(web, m.access).context()).token.can).toEqual(['read']);
    expect((await refresh(m)).body.scope).toBe('read');
    await web.json(alex, 'PUT', '/v1/space/api-policy', { maxScopes: ['read', 'write', 'delete', 'admin'], maxDays: 1 }, 'acme');
    await sys.admin.query(`update core.oauth_grant set created_at = created_at - interval '2 days'`);
    expect(await status(m.access)).toBe(401);
    await web.json(alex, 'PUT', '/v1/space/api-policy', { maxDays: 90 }, 'acme');
  });

  it('the nightly job forgets what is over and applications nobody allowed; living ones stay', async () => {
    const c = await connect(web, alex);
    const unused = (await register(web)).body.client_id;
    await sys.admin.query(`update core.oauth_client set created_at = now() - interval '8 days'`);
    await sys.k.runCoreJob('api.purge');
    const left = (await sys.admin.query(`select id from core.oauth_client`)).rows.map((r) => r.id);
    expect(left).toContain(c.clientId);
    expect(left).not.toContain(unused);
    expect(await status(c.access)).toBe(200);
    await sys.k.runCoreJob('api.purge', { now: new Date(Date.now() + 200 * 86_400_000) });
    expect((await sys.admin.query(`select count(*)::int as n from core.oauth_grant`)).rows[0].n).toBe(0);
    expect((await sys.admin.query(`select count(*)::int as n from core.oauth_token`)).rows[0].n).toBe(0);
  });
});

describe('the demo sign-in', () => {
  const demo = { email: DEV_EMAIL.maria, password: 'correct horse battery' };

  it('does not exist unless it is switched on', async () => {
    expect((await enter(web, demo.email, demo.password)).status).toBe(404);
    expect((await web.json(null, 'GET', '/v1/auth-config')).body.demo).toBeUndefined();
  });

  it('opens the one account with its password, and no other', async () => {
    const w = client(sys.k, { demo });
    expect((await w.json(null, 'GET', '/v1/auth-config')).body.demo).toBe(true);
    for (const [e, p] of [[demo.email, 'wrong'], [DEV_EMAIL.alex, demo.password], ['', '']] as const) expect((await enter(w, e, p)).status).toBe(401);
    const ok = await enter(w, demo.email.toUpperCase(), demo.password);
    expect(ok.status).toBe(200);
    const cookie = ok.headers.getSetCookie().map((x) => x.split(';')[0]).join('; ');
    expect((await (await w.http.app.request('/v1/me', { headers: { cookie } })).json()).account.email).toBe(demo.email);
    for (let i = 0; i < 7; i++) await enter(w, demo.email, 'wrong');
    expect((await enter(w, demo.email, demo.password)).status).toBe(429);
    await w.close();
  });

  it('never creates an account', async () => {
    const w = client(sys.k, { demo: { email: 'nobody@corp.test', password: demo.password } });
    expect((await enter(w, 'nobody@corp.test', demo.password)).status).toBe(401);
    expect((await sys.admin.query(`select 1 from core.account where email = 'nobody@corp.test'`)).rowCount).toBe(0);
    await w.close();
  });
});
