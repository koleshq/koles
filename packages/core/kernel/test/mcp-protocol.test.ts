/**
 * `/mcp` as a client meets it (ADR 0023): the official SDK's client on both revisions, who is let in at the door, and the
 * limits — of one token, of its writes, of a space, of failures, of a body, of what runs at the same time.
 */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEV_EMAIL } from '../src/index.ts';
import { Gate, RateLimit } from '../src/rate-limit.ts';
import { mcpOf } from '../src/config.ts';
import { boot, client, type Jar } from './harness.ts';
import { agent, makeToken, MCP_HEADERS, post, rpc } from './mcp-kit.ts';
import probe from './probe/probe.ts';

let sys: Awaited<ReturnType<typeof boot>>;
let web: ReturnType<typeof client>;
let alex: Jar;
let token = '';
beforeAll(async () => {
  sys = await boot('koles_test_mcp_protocol', [probe], { events: false });
  web = client(sys.k);
  alex = await web.signIn(DEV_EMAIL.alex);
  token = (await makeToken(web, alex, 'acme')).token;
});
afterAll(async () => {
  await web.close();
  await sys.close();
});

const fetch = (url: string | URL, init?: RequestInit) => Promise.resolve(web.http.app.request(new URL(url).pathname, init));
const connect = async (opts: ConstructorParameters<typeof Client>[1]) => {
  const c = new Client({ name: 'test', version: '1' }, opts);
  await c.connect(new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), { fetch, requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return c;
};

describe('the SDK client', () => {
  it.each([
    ['the 2025 revision', {}],
    ['negotiated', { versionNegotiation: { mode: 'auto' as const } }],
  ])('%s: lists the five tools and calls one', async (_n, opts) => {
    const c = await connect(opts);
    expect((await c.listTools()).tools.map((t) => t.name)).toEqual(['koles_context', 'koles_discover', 'koles_query', 'koles_execute', 'koles_batch']);
    const r = await c.callTool({ name: 'koles_execute', arguments: { command: 'probe.item.create', input: { title: 'by the SDK' } } });
    expect(JSON.parse((r.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ ok: true });
    expect((await c.callTool({ name: 'koles_execute', arguments: { command: 'no.such', input: {} } })).isError).toBe(true);
    await c.close();
  });
  it('a read-only token is offered no tool that writes, and has none', async () => {
    const t = (await makeToken(web, alex, 'acme', { scopes: ['read'] })).token;
    expect((await rpc(await post(web, t, 'tools/list'))).result.tools.map((x: { name: string }) => x.name)).toEqual(['koles_context', 'koles_discover', 'koles_query']);
    expect((await agent(web, t).execute('probe.item.create', { title: 'x' })).error).toEqual({ code: 'not_found', message: 'no such capability' });
  });
});

describe('the door', () => {
  it('a token and nothing else: no cookie, no header of the app, no token in the address', async () => {
    const none = await web.http.app.request('/mcp', { method: 'POST', headers: { ...MCP_HEADERS, cookie: alex.header, 'x-koles-space': 'acme' }, body: '{}' });
    expect([none.status, none.headers.get('www-authenticate')]).toEqual([401, 'Bearer']);
    expect((await web.http.app.request(`/mcp?token=${token}`, { method: 'POST', headers: MCP_HEADERS, body: '{}' })).status).toBe(401);
    // and it opens nothing but /mcp
    expect((await web.http.app.request('/v1/me', { headers: { authorization: `Bearer ${token}`, 'x-koles-space': 'acme' } })).status).toBe(401);
  });
  it('the space is the token’s, whatever a header says', async () => {
    const r = await rpc(await post(web, token, 'tools/call', { name: 'koles_context', arguments: {} }, { 'x-koles-space': 'globex' }));
    expect(JSON.parse(r.result.content[0].text).space.slug).toBe('acme');
  });
  it('POST only, no page of another site, nothing that looks like OAuth', async () => {
    for (const method of ['GET', 'DELETE']) expect((await web.http.app.request('/mcp', { method, headers: { authorization: `Bearer ${token}` } })).status).toBe(405);
    expect((await post(web, token, 'tools/list', {}, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await web.http.app.request('/.well-known/oauth-protected-resource/mcp')).status).toBe(404);
  });
  it('a body over 512 KB is refused before it is read', async () => {
    const r = await post(web, token, 'tools/call', { name: 'koles_context', arguments: { x: 'x'.repeat(600_000) } });
    expect(r.status).toBe(413);
  });
  it('KOLES_MCP=0: no such path, and the settings screen knows', async () => {
    const off = client(sys.k, { mcp: null });
    try {
      expect((await off.http.app.request('/mcp', { method: 'POST', headers: { ...MCP_HEADERS, authorization: `Bearer ${token}` }, body: '{}' })).status).toBe(404);
      const jar = await off.signIn(DEV_EMAIL.alex);
      expect((await off.json(jar, 'GET', '/v1/tokens', undefined, 'acme')).body.mcp).toBe(false);
    } finally {
      await off.close();
    }
  });
});

const limited = async (rate: { perToken: number; writes: number; perSpace: number }, f: (w: typeof web) => Promise<void>) => {
  const w = client(sys.k, { mcp: { rate } });
  try {
    await f(w);
  } finally {
    await w.close();
  }
};

const steps = (n: number) => Array.from({ length: n }, () => ['probe.item.create', { title: 'x' }] as [string, unknown]);

describe('limits', () => {
  it('calls of one token; another token is not held up', () =>
    limited({ perToken: 3, writes: 100, perSpace: 100 }, async (w) => {
      const a = agent(w, token);
      for (let i = 0; i < 3; i++) expect((await a.context()).error).toBeUndefined();
      expect((await a.context()).error).toMatchObject({ code: 'rate_limited', retryAfter: expect.any(Number) });
      const other = (await makeToken(web, alex, 'acme')).token;
      expect((await agent(w, other).context()).error).toBeUndefined();
    }));
  it('a batch counts every step, all or none', () =>
    limited({ perToken: 100, writes: 5, perSpace: 100 }, async (w) => {
      const a = agent(w, token);
      expect((await a.batch(steps(4))).ok).toBe(true);
      expect((await a.batch(steps(2))).error.code).toBe('rate_limited');
      expect((await a.execute('probe.item.create', { title: 'the fifth' })).ok).toBe(true);
      expect((await a.execute('probe.item.create', { title: 'the sixth' })).error.code).toBe('rate_limited');
      expect((await a.query({ op: 'list', type: 'probe.item' })).error).toBeUndefined(); // reading goes on
    }));
  it('a space, over all its tokens', () =>
    limited({ perToken: 100, writes: 100, perSpace: 2 }, async (w) => {
      const other = (await makeToken(web, alex, 'acme')).token;
      await agent(w, token).context();
      await agent(w, other).context();
      expect((await agent(w, token).context()).error.code).toBe('rate_limited');
    }));
  it('30 wrong tokens from one address wait; a right one passes', async () => {
    const w = client(sys.k);
    try {
      for (let i = 0; i < 30; i++) expect((await post(w, 'koles_pat_wrong', 'tools/list')).status).toBe(401);
      expect((await post(w, 'koles_pat_wrong', 'tools/list')).status).toBe(429);
      expect((await post(w, token, 'tools/list')).status).toBe(200);
    } finally {
      await w.close();
    }
  });
  it('at the same time: so many per key and in all, the rest wait their turn', async () => {
    const g = new Gate(2, 3);
    let now = 0;
    let top = 0;
    const by: Record<string, number> = {};
    const job = (key: string) =>
      g.run(key, async () => {
        top = Math.max(top, ++now);
        by[key] = (by[key] ?? 0) + 1;
        expect(by[key]).toBeLessThanOrEqual(2);
        await new Promise((r) => setTimeout(r, 2));
        now--;
        by[key]--;
        return key;
      });
    expect(await Promise.all(['a', 'a', 'a', 'a', 'b', 'b', 'c'].map(job))).toHaveLength(7);
    expect(top).toBe(3);
    await expect(g.run('a', () => Promise.reject(new Error('no')))).rejects.toThrow('no');
    expect(await job('a')).toBe('a'); // a failure frees its place
  });
  it('n at once: all or none', () => {
    let t = 0;
    const l = new RateLimit(5, 1000, () => t);
    expect(l.take('k', 4)).toBe(0);
    expect(l.take('k', 2)).toBe(1);
    expect(l.take('k', 1)).toBe(0);
    expect(l.full('k')).toBe(true);
    t = 1001;
    expect(l.take('k', 5)).toBe(0);
  });
  it('from the environment', () => {
    expect(mcpOf({})).toEqual({ rate: { perToken: 120, writes: 30, perSpace: 6000 }, maxChars: 16_000 });
    expect(mcpOf({ KOLES_MCP: '0' })).toBeNull();
    expect(mcpOf({ KOLES_MCP_WRITES_PER_MINUTE: '5', KOLES_MCP_MAX_CHARS: '8000' })).toMatchObject({ rate: { writes: 5 }, maxChars: 8000 });
    for (const bad of [{ KOLES_MCP: 'yes' }, { KOLES_MCP_MAX_CHARS: '100' }, { KOLES_MCP_PER_TOKEN_PER_MINUTE: '-1' }]) expect(() => mcpOf(bad), JSON.stringify(bad)).toThrow();
  });
});
