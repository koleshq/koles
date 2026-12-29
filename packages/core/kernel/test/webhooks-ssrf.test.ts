/** SSRF (ADR 0027): an outgoing webhook reaches public https hosts only, at the address that was checked, and follows nothing. */
import { createServer, type AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { isOpenUrl, isPublicIp } from '../src/index.ts';
import { FetchRefused, POST_NET, postTo, type PostNet } from '../src/oauth/net.ts';

const net = (answers: string[][], status = 200) => {
  const calls = { lookups: 0, posts: [] as string[] };
  const fake: PostNet = {
    lookup: () => Promise.resolve((answers[calls.lookups++] ?? answers.at(-1)!).map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))),
    post: (_url, address) => {
      calls.posts.push(address.address);
      return Promise.resolve({ status, retryAfter: null });
    },
  };
  return { fake, calls };
};
const send = (url: string, n: PostNet) => postTo(url, {}, Buffer.from('{}'), n);

describe('blocked addresses', () => {
  it.each([
    ['this host', '0.0.0.0'], ['loopback', '127.0.0.1'], ['loopback, not .1', '127.8.8.8'], ['private 10/8', '10.1.2.3'], ['private 172.16/12', '172.31.255.254'], ['private 192.168/16', '192.168.0.10'],
    ['carrier NAT', '100.64.0.1'], ['link-local', '169.254.10.10'], ['cloud metadata', '169.254.169.254'], ['Alibaba metadata', '100.100.100.200'], ['IETF', '192.0.0.192'], ['benchmark', '198.18.0.1'],
    ['multicast', '224.0.0.1'], ['reserved', '240.0.0.1'], ['broadcast', '255.255.255.255'],
    ['IPv6 any', '::'], ['IPv6 loopback', '::1'], ['IPv6 link-local', 'fe80::1'], ['IPv6 unique local', 'fd12:3456::1'], ['AWS IPv6 metadata', 'fd00:ec2::254'], ['IPv6 multicast', 'ff02::1'],
    ['mapped loopback', '::ffff:127.0.0.1'], ['mapped loopback in hex', '::ffff:7f00:1'], ['mapped metadata', '::ffff:169.254.169.254'], ['mapped private', '::ffff:10.0.0.1'], ['compatible loopback', '::127.0.0.1'],
    ['NAT64 loopback', '64:ff9b::127.0.0.1'], ['NAT64 metadata', '64:ff9b::a9fe:a9fe'], ['6to4 loopback', '2002:7f00:1::'], ['Teredo', '2001:0:1::1'], ['documentation', '2001:db8::1'],
  ])('%s %s', async (_what, ip) => {
    expect(isPublicIp(ip)).toBe(false);
    const { fake, calls } = net([[ip]]);
    await expect(send('https://hooks.example.com/x', fake)).rejects.toThrow(FetchRefused);
    expect(calls.posts).toEqual([]);
  });

  it('one private answer among public ones refuses the name', async () => {
    const { fake, calls } = net([['93.184.215.14', '10.0.0.1']]);
    await expect(send('https://hooks.example.com/', fake)).rejects.toThrow(FetchRefused);
    expect(calls.posts).toEqual([]);
  });

  it('public ones pass', () => {
    for (const ip of ['1.1.1.1', '93.184.215.14', '172.32.0.1', '2606:4700:4700::1111']) expect(isPublicIp(ip), ip).toBe(true);
  });
});

describe('blocked urls', () => {
  it.each([
    'http://hooks.example.com/', 'ftp://hooks.example.com/', 'file:///etc/passwd', 'gopher://hooks.example.com/', 'data:text/plain,x', 'javascript:alert(1)',
    'https://127.0.0.1/', 'https://2130706433/', 'https://0x7f000001/', 'https://0177.0.0.1/', 'https://127.1/', 'https://[::1]/', 'https://[::ffff:127.0.0.1]/', 'https://169.254.169.254/latest/meta-data/',
    'https://localhost/', 'https://localhost./', 'https://a.localhost/', 'https://printer.local/', 'https://metadata.google.internal/', 'https://db.internal/', 'https://intranet/',
    'https://user:pass@hooks.example.com/', 'https://hooks.example.com:8443/', 'https://hooks.example.com:22/', 'not a url', '',
  ])('%s', async (url) => {
    expect(isOpenUrl(url)).toBe(false);
    const { fake, calls } = net([['93.184.215.14']]);
    await expect(send(url, fake)).rejects.toThrow(FetchRefused);
    expect(calls).toEqual({ lookups: 0, posts: [] });
  });
});

describe('after the check', () => {
  it('rebinding: the name is asked once, the request goes to the address that was checked', async () => {
    const { fake, calls } = net([['93.184.215.14'], ['127.0.0.1']]);
    await send('https://rebind.example.com/', fake);
    expect(calls).toEqual({ lookups: 1, posts: ['93.184.215.14'] });
  });

  it('the real client connects to the given address and asks no DNS', async () => {
    let connected = 0;
    const server = createServer((s) => {
      connected++;
      s.destroy();
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const { port } = server.address() as AddressInfo;
    // no such name exists: only the pinned address can bring the connection here
    await expect(POST_NET.post(new URL(`https://no-such-host.invalid:${port}/`), { address: '127.0.0.1', family: 4 }, {}, Buffer.from('x'), AbortSignal.timeout(3000))).rejects.toThrow();
    expect(connected).toBe(1);
    server.close();
  });

  it('a redirect is an answer, not a direction', async () => {
    const { fake, calls } = net([['93.184.215.14']], 302);
    expect((await send('https://hooks.example.com/', fake)).status).toBe(302);
    expect(calls.posts).toHaveLength(1);
  });
});
