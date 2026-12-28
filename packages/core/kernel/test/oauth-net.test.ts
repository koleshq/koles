/** Reading an application's description at an address a stranger named (ADR 0024): nothing inside this server's network is reachable. */
import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { FETCH_MAX_BYTES, isOpenUrl, isPublicIp, isRedirectUri, readJson, redirectAllowed, type Net } from '../src/index.ts';

const answer = (body: string | Buffer[], headers: Record<string, string> = {}, statusCode = 200) =>
  Object.assign(Readable.from(Array.isArray(body) ? body : [Buffer.from(body)]), { statusCode, headers: { 'content-type': 'application/json', ...headers } }) as unknown as IncomingMessage;
const net = (ips: string[], res: () => IncomingMessage | Promise<IncomingMessage> = () => answer('{}')): Net & { went: string[] } => {
  const went: string[] = [];
  return { went, lookup: async () => ips.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })), get: async (_u, a) => (went.push(a.address), res()) };
};
const URL_ = 'https://app.example.com/client.json';

describe('the address', () => {
  it('private, loopback, link-local, shared, reserved and translated addresses are not public', () => {
    const no = ['127.0.0.1', '127.8.8.8', '10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '192.0.2.1', '198.18.0.1', '224.0.0.1', '255.255.255.255'];
    const no6 = ['::1', '::', 'fe80::1', 'fc00::1', 'fd00:ec2::254', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:7f00:1', '64:ff9b::a00:1', '64:ff9b:1::1', '2002:7f00:1::', '2002:a00:1::1', '2001::1', '2001:db8::1', 'ff02::1', '3fff::1'];
    for (const ip of [...no, ...no6, 'localhost', '']) expect(isPublicIp(ip), ip).toBe(false);
    for (const ip of ['1.1.1.1', '8.8.8.8', '172.32.0.1', '2606:4700::1111', '2a00:1450:4001::1']) expect(isPublicIp(ip), ip).toBe(true);
  });

  it('https on a public name only: no IP in any spelling, no port, no credentials, no local names', () => {
    for (const u of ['http://app.example.com/c', 'https://127.0.0.1/c', 'https://2130706433/c', 'https://0x7f.1/c', 'https://[::1]/c', 'https://localhost/c', 'https://intranet/c', 'https://db.internal/c', 'https://printer.local/c', 'https://a.localhost./c', 'https://u:p@app.example.com/c', 'https://app.example.com:8443/c', 'https://app.example.com/c#x', 'file:///etc/passwd', 'nonsense']) expect(isOpenUrl(u), u).toBe(false);
    expect(isOpenUrl(URL_)).toBe(true);
  });
});

describe('the reading', () => {
  it('a name with any private address is refused before a connection; the connection goes to the address that was checked', async () => {
    for (const ips of [['10.0.0.1'], ['1.1.1.1', '127.0.0.1'], ['::ffff:169.254.169.254'], []]) {
      const n = net(ips);
      await expect(readJson(URL_, n)).rejects.toThrow(/public https|not found/);
      expect(n.went).toEqual([]);
    }
    let asked = 0;
    const rebinding: Net & { went: string[] } = { ...net(['1.1.1.1']), lookup: async () => [{ address: asked++ ? '127.0.0.1' : '1.1.1.1', family: 4 }] };
    await readJson(URL_, rebinding);
    expect([asked, rebinding.went]).toEqual([1, ['1.1.1.1']]);
  });

  it('no redirects, JSON only, a size limit with and without Content-Length, a time limit', async () => {
    await expect(readJson(URL_, net(['1.1.1.1'], () => answer('', { location: 'http://127.0.0.1/' }, 302)))).rejects.toThrow('it answered 302');
    await expect(readJson(URL_, net(['1.1.1.1'], () => answer('<html>', { 'content-type': 'text/html' })))).rejects.toThrow('not JSON');
    await expect(readJson(URL_, net(['1.1.1.1'], () => answer('{"a":')))).rejects.toThrow('not JSON');
    await expect(readJson(URL_, net(['1.1.1.1'], () => answer('{}', { 'content-length': String(FETCH_MAX_BYTES + 1) })))).rejects.toThrow('too large');
    await expect(readJson(URL_, net(['1.1.1.1'], () => answer(Array.from({ length: 40 }, () => Buffer.alloc(1024, 32)))))).rejects.toThrow('too large');
    await expect(readJson(URL_, net(['1.1.1.1'], () => new Promise(() => {})), 50)).rejects.toThrow('in time');
    await expect(readJson(URL_, { ...net([]), lookup: () => new Promise(() => {}) }, 50)).rejects.toThrow('in time');
    expect(await readJson(URL_, net(['1.1.1.1'], () => answer('{"a":1}', { 'cache-control': 'public, max-age=60' })))).toEqual({ json: { a: 1 }, maxAge: 60 });
  });
});

describe('where a code may go', () => {
  it('https, this device over http, an application’s own scheme', () => {
    for (const u of ['https://claude.ai/api/mcp/auth_callback', 'http://localhost:3118/callback', 'http://127.0.0.1/cb', 'http://[::1]:9/cb', 'cursor://anysphere.cursor-retrieval/oauth/callback', 'com.example.app:/cb']) expect(isRedirectUri(u), u).toBe(true);
    for (const u of ['http://example.com/cb', 'https://a.com/cb#x', 'https://u:p@a.com/cb', 'javascript:alert(1)', 'data:text/html,x', 'file:///x', 'blob:https://a.com/x', 'intent://x', 'https://a.com/ cb', '/cb', `https://a.com/${'x'.repeat(1001)}`]) expect(isRedirectUri(u), u).toBe(false);
  });

  it('is compared letter by letter, except the port of this device', () => {
    const has = ['https://a.com/cb', 'http://localhost/cb'];
    expect(redirectAllowed('https://a.com/cb', has)).toBe(true);
    expect(redirectAllowed('http://localhost:51234/cb', has)).toBe(true);
    for (const u of ['https://a.com/cb/', 'https://a.com/cb?x=1', 'https://a.com:444/cb', 'https://a.com.evil.com/cb', 'https://b.com/cb', 'http://localhost:1/other', 'http://127.0.0.1:1/cb', 'http://localhost.evil.com/cb']) expect(redirectAllowed(u, has), u).toBe(false);
  });
});
