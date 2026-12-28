/**
 * BlobStore contract (ADR 0016 §1): one suite, run against both adapters — the local file system and S3 through a real
 * S3-compatible HTTP server (s3rver, in process: PutObject, multipart, CopyObject, Range GET, HEAD, DELETE over HTTP;
 * it parses the SigV4 Authorization header and checks the key id — it does not recompute v4 signatures).
 * The S3 store uses a tiny part size here so the multipart path (and its abort) runs without 16 MiB bodies.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import S3rver from 's3rver';
import { BlobError, FsBlobStore, S3BlobStore, type BlobStore } from '../src/blob/index.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'koles-blob-'));
let s3srv: S3rver;
let s3: S3BlobStore;
const fsStore = new FsBlobStore(path.join(tmp, 'fs'));

beforeAll(async () => {
  s3srv = new S3rver({ port: 0, address: '127.0.0.1', silent: true, directory: path.join(tmp, 's3'), vhostBuckets: false, configureBuckets: [{ name: 'koles-test' }] });
  const addr = await s3srv.run();
  s3 = new S3BlobStore({ endpoint: `http://127.0.0.1:${addr.port}`, region: 'us-east-1', bucket: 'koles-test', accessKeyId: 'S3RVER', secretAccessKey: 'S3RVER', partSize: 64 * 1024 });
});
afterAll(async () => {
  await s3srv?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const bytes = (n: number, seed = 7) => {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (i * 31 + seed) & 0xff;
  return b;
};
/** A body delivered in `chunk`-sized pieces, as a request stream would be. */
const streamOf = (b: Uint8Array, chunk = 16 * 1024) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < b.byteLength; i += chunk) c.enqueue(b.slice(i, i + chunk));
      c.close();
    },
  });
const read = async (s: ReadableStream<Uint8Array>) => new Uint8Array(await new Response(s).arrayBuffer());
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof BlobError ? e.code : String(e);
  }
};

const adapters: Array<[string, () => BlobStore]> = [
  ['fs', () => fsStore],
  ['s3', () => s3],
];

const key = () => `tmp/${randomUUID()}`;

describe.each(adapters)('BlobStore contract: %s', (_name, store) => {
  it('put → head → get returns the same bytes, with size and SHA-256 computed from the stream', async () => {
    const k = key();
    for (const n of [0, 5, 200 * 1024 + 3]) {
      const b = bytes(n);
      const r = await store().put(k, streamOf(b), { contentType: 'text/plain', size: n });
      expect(r).toEqual({ size: n, sha256: sha(b) });
      expect((await store().head(k))?.size).toBe(n);
      expect(sha(await read(await store().get(k)))).toBe(sha(b));
    }
  });

  it('get with a byte range returns just that range', async () => {
    const k = key();
    const b = bytes(1000);
    await store().put(k, streamOf(b, 100));
    expect(await read(await store().get(k, { start: 10, end: 19 }))).toEqual(b.slice(10, 20));
    expect(await read(await store().get(k, { start: 990, end: 999 }))).toEqual(b.slice(990));
  });

  it('delete removes the object; deleting a missing one is fine; a missing key is not_found / null', async () => {
    const k = key();
    await store().put(k, streamOf(bytes(10)));
    await store().delete(k);
    expect(await store().head(k)).toBeNull();
    expect(await code(store().get(k))).toBe('not_found');
    await store().delete(k); // idempotent
    expect(await code(store().get(`tmp/${randomUUID()}`))).toBe('not_found');
  });

  it('commit moves a temporary object to its final key', async () => {
    const from = key();
    const to = `t/${randomUUID()}/${randomUUID()}`;
    const b = bytes(70 * 1024);
    await store().put(from, streamOf(b));
    await store().commit(from, to);
    expect(await store().head(from)).toBeNull();
    expect(sha(await read(await store().get(to)))).toBe(sha(b));
    expect(await code(store().commit(key(), `t/${randomUUID()}`))).toBe('not_found');
  });

  it('the size limit stops the stream with file_too_large and leaves nothing behind', async () => {
    const k = key();
    let pulled = 0;
    const total = 400 * 1024;
    const src = bytes(total);
    // A lazy source: counts how much of the body was actually read before the store gave up.
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (pulled >= total) return c.close();
        const piece = src.slice(pulled, pulled + 16 * 1024);
        pulled += piece.byteLength;
        c.enqueue(piece);
      },
    });
    expect(await code(store().put(k, body, { maxBytes: 100 * 1024 }))).toBe('file_too_large');
    expect(pulled).toBeLessThan(total); // aborted early, not drained
    expect(await store().head(k)).toBeNull();
    // Exactly at the limit is allowed.
    expect((await store().put(k, streamOf(bytes(1024)), { maxBytes: 1024 })).size).toBe(1024);
  });

  it('refuses keys that could escape (path traversal, absolute, empty segments)', async () => {
    for (const bad of ['../etc/passwd', 'tmp/../../x', '/abs', 'a//b', 'a/./b', '', 'UPPER', 'tmp/..']) {
      expect(await code(store().put(bad, streamOf(bytes(1))))).toBe('bad_key');
      expect(await code(store().get(bad))).toBe('bad_key');
    }
  });
});

describe('FsBlobStore specifics', () => {
  it('keeps objects under its root and leaves no partial file after a failed write', async () => {
    expect(fsStore.pathOf('t/a/b').startsWith(path.join(tmp, 'fs') + path.sep)).toBe(true);
    expect(() => fsStore.pathOf('../outside')).toThrow(BlobError);
    const k = `tmp/${randomUUID()}`;
    await fsStore.put(k, streamOf(bytes(300 * 1024)), { maxBytes: 1024 }).catch(() => {});
    expect(fs.readdirSync(path.join(tmp, 'fs', 'tmp')).filter((f) => f.startsWith(k.slice(4)))).toEqual([]);
  });
});

describe('S3BlobStore specifics', () => {
  // s3rver parses the SigV4 Authorization header and checks the access key id, but does not recompute v4 signatures.
  it('requests carry a SigV4 Authorization: an unknown access key is refused by the emulator', async () => {
    const bad = new S3BlobStore({ ...s3.opts, accessKeyId: 'NOPE' });
    expect(await code(bad.put(`tmp/${randomUUID()}`, streamOf(bytes(10))))).toBe('storage');
  });
});
