/**
 * `BlobStore` on the local file system (ADR 0016 §1, dev default): `<root>/<key>`, root = `.local/files`.
 * A write goes to `<key>.part-<random>` and is renamed into place only when complete, so a failed or oversized
 * upload never leaves a partial object; a key that would resolve outside the root is refused.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { BlobError, checkKey, Meter, type BlobBody, type BlobHead, type BlobPutOptions, type BlobPutResult, type BlobStore, type ByteRange } from './store.ts';

export class FsBlobStore implements BlobStore {
  readonly kind = 'fs' as const;
  readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  /** Key → absolute path, never outside the root (defence in depth after `checkKey`). */
  pathOf(key: string): string {
    const p = path.resolve(this.root, checkKey(key));
    if (!p.startsWith(this.root + path.sep)) throw new BlobError('bad_key', `bad blob key: ${key}`);
    return p;
  }

  async put(key: string, body: BlobBody, opts: BlobPutOptions = {}): Promise<BlobPutResult> {
    const dest = this.pathOf(key);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    const part = `${dest}.part-${randomUUID()}`;
    const meter = new Meter(opts.maxBytes);
    try {
      await pipeline(Readable.from(meter.pipe(body)), fs.createWriteStream(part, { flags: 'wx' }));
      await fsp.rename(part, dest);
    } catch (e) {
      await fsp.rm(part, { force: true });
      throw e;
    }
    return meter.result();
  }

  async get(key: string, range?: ByteRange): Promise<ReadableStream<Uint8Array>> {
    const p = this.pathOf(key);
    const handle = await fsp.open(p, 'r').catch((e: NodeJS.ErrnoException) => {
      throw e.code === 'ENOENT' || e.code === 'EISDIR' ? new BlobError('not_found', 'no such blob') : e;
    });
    const stream = handle.createReadStream(range ? { start: range.start, end: range.end } : {});
    return Readable.toWeb(stream) as ReadableStream<Uint8Array>;
  }

  async head(key: string): Promise<BlobHead | null> {
    const st = await fsp.stat(this.pathOf(key)).catch(() => null);
    return st?.isFile() ? { size: st.size, contentType: null } : null;
  }

  async delete(key: string): Promise<void> {
    await fsp.rm(this.pathOf(key), { force: true });
  }

  async sweepTemp(before: Date): Promise<number> {
    const dir = path.join(this.root, 'tmp');
    let swept = 0;
    for (const f of await fsp.readdir(dir).catch(() => [] as string[])) {
      const p = path.join(dir, f);
      const st = await fsp.lstat(p).catch(() => null);
      if (!st?.isFile() || st.mtimeMs >= before.getTime()) continue;
      await fsp.rm(p, { force: true });
      swept++;
    }
    return swept;
  }

  async commit(from: string, to: string): Promise<void> {
    const src = this.pathOf(from);
    const dest = this.pathOf(to);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.rename(src, dest).catch((e: NodeJS.ErrnoException) => {
      throw e.code === 'ENOENT' ? new BlobError('not_found', 'no such blob') : e;
    });
  }
}
