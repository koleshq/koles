/** Storage of file bytes (ADR 0016 §1): the interface, two adapters, and the installation config from env. */
import { FsBlobStore } from './fs.ts';
import { S3BlobStore } from './s3.ts';
import type { BlobStore } from './store.ts';

export { BlobError, checkKey, Meter, type BlobBody, type BlobHead, type BlobPutOptions, type BlobPutResult, type BlobStore, type ByteRange } from './store.ts';
export { FsBlobStore } from './fs.ts';
export { S3BlobStore, type S3Options } from './s3.ts';

/**
 * The installation's store, from env:
 *   KOLES_BLOB=fs (default) — KOLES_FILES_DIR, default `fsRoot` (`.local/files` of the repo)
 *   KOLES_BLOB=s3 — KOLES_S3_ENDPOINT, KOLES_S3_REGION (default us-east-1), KOLES_S3_BUCKET, KOLES_S3_ACCESS_KEY_ID, KOLES_S3_SECRET_ACCESS_KEY
 */
export function blobStoreFromEnv(fsRoot: string, env: NodeJS.ProcessEnv = process.env): BlobStore {
  const kind = env.KOLES_BLOB ?? 'fs';
  if (kind === 'fs') return new FsBlobStore(env.KOLES_FILES_DIR ?? fsRoot);
  if (kind !== 's3') throw new Error(`KOLES_BLOB must be fs or s3, got ${kind}`);
  const need = (name: string) => {
    const v = env[name];
    if (!v) throw new Error(`KOLES_BLOB=s3 needs ${name}`);
    return v;
  };
  return new S3BlobStore({
    endpoint: need('KOLES_S3_ENDPOINT'),
    region: env.KOLES_S3_REGION ?? 'us-east-1',
    bucket: need('KOLES_S3_BUCKET'),
    accessKeyId: need('KOLES_S3_ACCESS_KEY_ID'),
    secretAccessKey: need('KOLES_S3_SECRET_ACCESS_KEY'),
  });
}
