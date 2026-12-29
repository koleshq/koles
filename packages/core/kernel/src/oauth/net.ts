/**
 * Requests to an address a stranger named: reading a JSON document (ADR 0024: an application's metadata) and posting to a
 * browser's push service (ADR 0026). The danger is this server's own
 * network, so: https on a public name only, every address the name resolves to must be public, the connection goes to exactly
 * the address that was checked (a second DNS answer cannot move it), no redirects, a time and a size limit.
 */
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import type { IncomingMessage } from 'node:http';

export const FETCH_TIMEOUT_MS = 5000;
export const FETCH_MAX_BYTES = 32 * 1024;
export const POST_TIMEOUT_MS = 10_000;

const closed = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) closed.addSubnet(net, bits, 'ipv4');
const global6 = new BlockList();
global6.addSubnet('2000::', 3, 'ipv6');
/** Inside 2000::/3 and still not a public host: Teredo, ORCHID, documentation, and 6to4, which carries an IPv4 address. */
const closed6 = new BlockList();
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) closed6.addSubnet(net, bits, 'ipv6');

/** An address of the open internet. Everything unknown is not: mapped, translated (NAT64) and local IPv6 lie outside 2000::/3. */
export function isPublicIp(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return !closed.check(ip, 'ipv4');
  return v === 6 && global6.check(ip, 'ipv6') && !closed6.check(ip, 'ipv6');
}

/** An address worth resolving at all: https, a dotted name rather than an IP, no credentials, no other port, no fragment. */
export function isOpenUrl(raw: string): boolean {
  if (!URL.canParse(raw)) return false;
  const u = new URL(raw);
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (u.protocol !== 'https:' || u.username || u.password || u.port || u.hash) return false;
  if (host.startsWith('[') || isIP(host) || !host.includes('.')) return false;
  return !/\.(?:localhost|local|internal|intranet|lan|home|corp|arpa|test|invalid|example)$/.test(host);
}

export class FetchRefused extends Error {
  override name = 'FetchRefused';
}

export interface Net {
  /** All addresses of a name. */
  lookup(host: string): Promise<LookupAddress[]>;
  /** One GET to `address`, whatever the name says by then. */
  get(url: URL, address: LookupAddress, signal: AbortSignal): Promise<IncomingMessage>;
}

const pinned = (address: LookupAddress) => (_h: string, o: { all?: boolean }, cb: (e: null, a: string | LookupAddress[], f?: number) => void) => (o.all ? cb(null, [address]) : cb(null, address.address, address.family));

export const NET: Net = {
  lookup: (host) => new Promise((ok, no) => dnsLookup(host, { all: true }, (e, all) => (e ? no(e) : ok(all)))),
  get: (url, address, signal) =>
    new Promise((ok, no) => {
      const req = httpsRequest(url, { method: 'GET', agent: false, signal, lookup: pinned(address), headers: { accept: 'application/json', 'user-agent': 'koles-oauth', 'accept-encoding': 'identity' } }, ok);
      req.on('error', no);
      req.end();
    }),
};

/** What `post` needs of the network. */
export interface PostNet {
  lookup: Net['lookup'];
  /** One POST to `address`, whatever the name says by then. */
  post(url: URL, address: LookupAddress, headers: Record<string, string>, body: Buffer, signal: AbortSignal): Promise<{ status: number; retryAfter: string | null }>;
}

export const POST_NET: PostNet = {
  lookup: (host) => NET.lookup(host),
  post: (url, address, headers, body, signal) =>
    new Promise((ok, no) => {
      const req = httpsRequest(url, { method: 'POST', agent: false, signal, lookup: pinned(address), headers: { ...headers, 'content-length': String(body.length) } }, (res) => {
        // only the status matters: the body is never read, so it cannot be endless
        ok({ status: res.statusCode ?? 0, retryAfter: res.headers['retry-after'] ?? null });
        res.destroy();
      });
      req.on('error', no);
      req.end(body);
    }),
};

/** An address of a public host to connect to; every address its name has must be public. */
export async function publicAddress(raw: string, net: Pick<Net, 'lookup'>): Promise<LookupAddress> {
  if (!isOpenUrl(raw)) throw new FetchRefused('the address must be a public https address');
  const all = await net.lookup(new URL(raw).hostname).catch(() => []);
  if (!all.length) throw new FetchRefused('its address was not found');
  if (!all.every((a) => isPublicIp(a.address))) throw new FetchRefused('the address must be a public https address');
  return all[0]!;
}

/** Posts to a public https address; redirects are not followed. Throws `FetchRefused` when the address may not be reached. */
export async function postTo(raw: string, headers: Record<string, string>, body: Buffer, net: PostNet = POST_NET, timeoutMs = POST_TIMEOUT_MS) {
  const signal = AbortSignal.timeout(timeoutMs);
  const late = new Promise<never>((_, no) => signal.addEventListener('abort', () => no(new Error('it did not answer in time')), { once: true }));
  late.catch(() => {});
  return Promise.race([publicAddress(raw, net).then((address) => net.post(new URL(raw), address, headers, body, signal)), late]);
}

/** A GET whose body is the caller's to read and to destroy: `openGet` checks the address, not what comes. */
export interface GetNet {
  lookup: Net['lookup'];
  get(url: URL, address: LookupAddress, headers: Record<string, string>, signal: AbortSignal): Promise<IncomingMessage>;
}
export const GET_NET: GetNet = {
  lookup: (host) => NET.lookup(host),
  get: (url, address, headers, signal) =>
    new Promise((ok, no) => {
      const req = httpsRequest(url, { method: 'GET', agent: false, signal, lookup: pinned(address), headers: { 'accept-encoding': 'identity', 'user-agent': 'koles', ...headers } }, ok);
      req.on('error', no);
      req.end();
    }),
};

/** Opens a public https address, at the address that was checked; a redirect is an answer like any other. The time covers the body too. */
export async function openGet(raw: string, headers: Record<string, string>, timeoutMs: number, net: GetNet = GET_NET): Promise<IncomingMessage> {
  return net.get(new URL(raw), await publicAddress(raw, net), headers, AbortSignal.timeout(timeoutMs));
}

/** The document and how long its owner lets it be kept (seconds; null — not said). Throws `FetchRefused` with a reason fit to be shown. */
export async function readJson(raw: string, net: Net = NET, timeoutMs = FETCH_TIMEOUT_MS): Promise<{ json: unknown; maxAge: number | null }> {
  if (!isOpenUrl(raw)) throw new FetchRefused('the address must be a public https address');
  const url = new URL(raw);
  const signal = AbortSignal.timeout(timeoutMs);
  const late = new Promise<never>((_, no) => signal.addEventListener('abort', () => no(new FetchRefused('it did not answer in time')), { once: true }));
  late.catch(() => {});
  const work = async () => {
    const res = await net.get(url, await publicAddress(raw, net), signal);
    try {
      if (res.statusCode !== 200) throw new FetchRefused(`it answered ${res.statusCode}`);
      if (!/^application\/(?:[\w.-]+\+)?json\b/i.test(res.headers['content-type'] ?? '')) throw new FetchRefused('it is not JSON');
      if (Number(res.headers['content-length'] ?? 0) > FETCH_MAX_BYTES) throw new FetchRefused('it is too large');
      const parts: Buffer[] = [];
      let size = 0;
      for await (const part of res as AsyncIterable<Buffer>) {
        if ((size += part.length) > FETCH_MAX_BYTES) throw new FetchRefused('it is too large');
        parts.push(part);
      }
      const maxAge = /(?:^|[\s,])max-age=(\d{1,9})/i.exec(res.headers['cache-control'] ?? '')?.[1];
      try {
        return { json: JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown, maxAge: maxAge === undefined ? null : Number(maxAge) };
      } catch {
        throw new FetchRefused('it is not JSON');
      }
    } finally {
      res.destroy();
    }
  };
  try {
    return await Promise.race([work(), late]);
  } catch (e) {
    if (e instanceof FetchRefused) throw e;
    throw new FetchRefused(signal.aborted ? 'it did not answer in time' : 'it could not be read');
  }
}
