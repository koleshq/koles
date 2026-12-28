/**
 * `BlobStore` (ADR 0016 §1) — where the bytes of files live. The core writes metadata (core.file) through commands and
 * bytes through this interface; nothing else touches storage. Two adapters behind one interface and one contract
 * test suite (`test/blob.test.ts`): the local file system (`FsBlobStore`, dev default) and any S3-compatible service
 * (`S3BlobStore`).
 *
 * Keys are opaque to callers but safe by construction: lowercase ascii segments joined by `/`, no `.`/`..` segments,
 * no leading slash — an adapter refuses anything else (`bad_key`) before touching storage.
 */
import { createHash, type Hash } from 'node:crypto';

export interface BlobPutOptions {
  contentType?: string;
  /** Declared size (Content-Length); a hint only — the limit is enforced on the bytes actually read. */
  size?: number;
  /** Abort the write with `file_too_large` once more than this many bytes arrive; nothing is left behind. */
  maxBytes?: number;
}

export interface BlobPutResult {
  size: number;
  /** Lowercase hex SHA-256 of the stored bytes, computed while streaming. */
  sha256: string;
}

export interface BlobHead {
  size: number;
  contentType: string | null;
}

/** Inclusive byte range, as in HTTP `Range: bytes=start-end`. */
export interface ByteRange {
  start: number;
  end: number;
}

export type BlobBody = ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>;

export interface BlobStore {
  readonly kind: 'fs' | 's3';
  /** Streams `body` to `key` (replacing it), counting size and SHA-256; over `maxBytes` → BlobError `file_too_large`, no object written. */
  put(key: string, body: BlobBody, opts?: BlobPutOptions): Promise<BlobPutResult>;
  /** The object's bytes (or the inclusive `range` of them); missing → BlobError `not_found`. */
  get(key: string, range?: ByteRange): Promise<ReadableStream<Uint8Array>>;
  /** Size and type, or null when there is no such object. */
  head(key: string): Promise<BlobHead | null>;
  /** Removes the object; a missing one is not an error. */
  delete(key: string): Promise<void>;
  /** Moves an uploaded temporary object to its final key (the upload's commit step). Missing `from` → `not_found`. */
  commit(from: string, to: string): Promise<void>;
  /**
   * Removes unfinished uploads (`tmp/…`) last written before `before`; returns how many. Absent where the storage does it by
   * itself: on S3 it is a lifecycle rule for the prefix `tmp/`.
   */
  sweepTemp?(before: Date): Promise<number>;
}

export class BlobError extends Error {
  readonly code: 'not_found' | 'file_too_large' | 'bad_key' | 'storage';
  constructor(code: 'not_found' | 'file_too_large' | 'bad_key' | 'storage', message: string) {
    super(message);
    this.code = code;
  }
}

const SEGMENT = /^[a-z0-9][a-z0-9._-]*$/;

/** A key the adapters accept: `tmp/<uuid>`, `t/<tenant>/<file>`. Anything that could escape the root is refused. */
export function checkKey(key: string): string {
  if (typeof key !== 'string' || !key || key.length > 512) throw new BlobError('bad_key', 'bad blob key');
  for (const s of key.split('/')) if (!SEGMENT.test(s) || s === '.' || s === '..' || s.includes('..')) throw new BlobError('bad_key', `bad blob key: ${key}`);
  return key;
}

async function* chunks(body: BlobBody): AsyncGenerator<Uint8Array> {
  if (!('getReader' in body)) {
    yield* body;
    return;
  }
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    // An early exit (limit hit, storage error) stops reading the source instead of draining it.
    await reader.cancel().catch(() => {});
  }
}

/** The body as it passes through: counts bytes, hashes them, and throws `file_too_large` the moment the limit is crossed. */
export class Meter {
  size = 0;
  private readonly hash: Hash = createHash('sha256');
  private readonly maxBytes: number;
  constructor(maxBytes = Number.POSITIVE_INFINITY) {
    this.maxBytes = maxBytes;
  }

  async *pipe(body: BlobBody): AsyncGenerator<Uint8Array> {
    for await (const chunk of chunks(body)) {
      this.size += chunk.byteLength;
      if (this.size > this.maxBytes) throw new BlobError('file_too_large', `the file is larger than ${this.maxBytes} bytes`);
      this.hash.update(chunk);
      yield chunk;
    }
  }

  result(): BlobPutResult {
    return { size: this.size, sha256: this.hash.digest('hex') };
  }
}
