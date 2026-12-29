/** SSRF (ADR 0027): an outgoing webhook reaches public https hosts only, at the address that was checked, and follows nothing. */
import { createServer as createHttpServer } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { isOpenUrl, isPrivateIp, isPublicIp } from '../src/index.ts';
import { FetchRefused, POST_NET, postTo, targetOf, type PostNet } from '../src/oauth/net.ts';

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
/** The same with KOLES_WEBHOOKS_ALLOW_PRIVATE=1. */
const lan = (url: string, n: PostNet) => postTo(url, {}, Buffer.from('{}'), n, { allowPrivate: true });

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

describe('with KOLES_WEBHOOKS_ALLOW_PRIVATE=1', () => {
  it.each([
    ['http://192.168.1.20:5678/webhook/x', '192.168.1.20'], ['http://10.0.0.7/', '10.0.0.7'], ['https://172.16.0.1:8443/', '172.16.0.1'], ['http://172.31.255.254/', '172.31.255.254'],
    ['http://n8n:5678/webhook/x', '172.18.0.4'], ['http://printer.local/', '192.168.0.9'], ['https://ci.corp/', '10.2.3.4'], ['http://hooks.example.com/', '10.2.3.4'],
    ['http://[fd12:3456::1]:8080/', 'fd12:3456::1'], ['http://nas.local/', 'fc00::5'],
  ])('%s at %s is reached, and only when it is on', async (url, ip) => {
    expect([isPrivateIp(ip), isPublicIp(ip)]).toEqual([true, false]);
    const on = net([[ip]]);
    await lan(url, on.fake);
    expect(on.calls.posts).toEqual([ip]);
    expect(await targetOf(url, on.fake, { allowPrivate: true })).toMatchObject({ isPrivate: true });
    const off = net([[ip]]);
    await expect(send(url, off.fake)).rejects.toThrow('the address must be a public https address');
    expect(off.calls.posts).toEqual([]);
  });

  it.each([
    ['loopback', '127.0.0.1'], ['loopback, not .1', '127.8.8.8'], ['IPv6 loopback', '::1'], ['this host', '0.0.0.0'], ['IPv6 any', '::'],
    ['link-local', '169.254.10.10'], ['IPv6 link-local', 'fe80::1'], ['IPv6 link-local with a zone', 'fe80::1%eth0'],
    ['cloud metadata', '169.254.169.254'], ['ECS credentials', '169.254.170.2'], ['Alibaba metadata', '100.100.100.200'], ['Azure’s host', '168.63.129.16'],
    ['AWS IPv6 metadata', 'fd00:ec2::254'], ['AWS IPv6 credentials', 'fd00:ec2::23'], ['AWS metadata in full', 'fd00:0ec2:0:0:0:0:0:254'], ['Google IPv6 metadata', 'fd20:ce::254'], ['Oracle IPv6 metadata', 'fd00:c1::a9fe:a9fe'], ['Scaleway IPv6 metadata', 'fd00:42::42'], ['with a zone', 'fd00:ec2::254%eth0'],
    ['mapped loopback', '::ffff:127.0.0.1'], ['mapped metadata', '::ffff:169.254.169.254'], ['mapped private', '::ffff:10.0.0.1'], ['NAT64 metadata', '64:ff9b::a9fe:a9fe'], ['6to4 loopback', '2002:7f00:1::'],
    ['carrier NAT', '100.64.0.1'], ['multicast', '224.0.0.1'], ['broadcast', '255.255.255.255'],
  ])('%s %s stays closed, over http and https', async (_what, ip) => {
    expect([isPrivateIp(ip), isPublicIp(ip)]).toEqual([false, false]);
    for (const url of ['http://inside.local/', 'https://inside.local/', 'https://hooks.example.com/']) {
      const { fake, calls } = net([[ip]]);
      await expect(lan(url, fake)).rejects.toThrow(FetchRefused);
      expect(calls.posts).toEqual([]);
    }
  });

  it.each(['http://127.0.0.1/', 'http://localhost:4010/', 'http://2130706433/', 'http://0x7f000001/', 'http://0177.0.0.1/', 'http://127.1/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://169.254.169.254/latest/meta-data/', 'http://[fd00:ec2::254]/latest/'])('%s, resolved for real, stays closed', async (url) => {
    const posts: string[] = [];
    const post: PostNet['post'] = (u) => {
      posts.push(u.href);
      return Promise.resolve({ status: 200, retryAfter: null });
    };
    await expect(lan(url, { lookup: POST_NET.lookup, post })).rejects.toThrow(FetchRefused);
    expect(posts).toEqual([]);
  });

  it('a public host is still https on 443 only; a name with a private and any other address is refused', async () => {
    for (const url of ['http://hooks.example.com/', 'https://hooks.example.com:8443/', 'https://93.184.215.14/', 'http://intranet/']) {
      const { fake, calls } = net([['93.184.215.14']]);
      await expect(lan(url, fake), url).rejects.toThrow(FetchRefused);
      expect(calls.posts).toEqual([]);
    }
    expect(await targetOf('https://hooks.example.com/', net([['93.184.215.14']]).fake, { allowPrivate: true })).toMatchObject({ isPrivate: false });
    for (const mix of [['10.0.0.1', '93.184.215.14'], ['10.0.0.1', '127.0.0.1'], ['192.168.0.2', '169.254.169.254']]) await expect(lan('https://hooks.example.com/', net([mix]).fake), mix.join()).rejects.toThrow(FetchRefused);
  });

  it('no credentials, no other protocol; the name is asked once and a redirect is not followed', async () => {
    for (const url of ['ftp://10.0.0.1/', 'file:///etc/passwd', 'http://user:pass@10.0.0.1/', 'gopher://10.0.0.1/', '']) await expect(lan(url, net([['10.0.0.1']]).fake), url).rejects.toThrow(FetchRefused);
    const { fake, calls } = net([['10.0.0.1'], ['127.0.0.1']], 302);
    expect((await lan('http://rebind.local/', fake)).status).toBe(302);
    expect(calls).toEqual({ lookups: 1, posts: ['10.0.0.1'] });
  });

  it('the real client speaks http to the address that was checked', async () => {
    let got = '';
    const server = createHttpServer((q, s) => {
      q.on('data', (d: Buffer) => (got += d.toString())).on('end', () => s.writeHead(204).end());
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const { port } = server.address() as AddressInfo;
    expect(await POST_NET.post(new URL(`http://no-such-host.invalid:${port}/`), { address: '127.0.0.1', family: 4 }, {}, Buffer.from('x'), AbortSignal.timeout(3000))).toEqual({ status: 204, retryAfter: null });
    expect(got).toBe('x');
    server.close();
  });
});
