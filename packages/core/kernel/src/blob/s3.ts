/**
 * `BlobStore` on any S3-compatible service (ADR 0016 §1): AWS S3, MinIO, R2, Ceph… Requests are SigV4-signed with
 * `aws4fetch` (≈ 10 KB, fetch + WebCrypto, no SDK), path-style URLs `<endpoint>/<bucket>/<key>`.
 *
 * S3 needs a Content-Length per request, and a streamed upload of unknown length must not be buffered whole:
 * `put` holds at most one part (`partSize`, 8 MiB) in memory — a body that fits one part is a single PutObject,
 * a longer one a multipart upload (aborted on any failure, including `file_too_large`, so nothing remains).
 * `commit` = CopyObject + DeleteObject (S3 has no rename).
 */
import { AwsClient } from 'aws4fetch';
import { BlobError, checkKey, Meter, type BlobBody, type BlobHead, type BlobPutOptions, type BlobPutResult, type BlobStore, type ByteRange } from './store.ts';

export interface S3Options {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Multipart part size in bytes (S3 minimum 5 MiB except the last part). Default 8 MiB. */
  partSize?: number;
}

const DEFAULT_PART = 8 * 1024 * 1024;
const encodeKey = (key: string) => key.split('/').map(encodeURIComponent).join('/');
const tag = (xml: string, name: string) => new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1];
const xmlEscape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function concat(parts: Uint8Array[], size: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

export class S3BlobStore implements BlobStore {
  readonly kind = 's3' as const;
  private readonly aws: AwsClient;
  private readonly base: string;
  private readonly partSize: number;

  readonly opts: S3Options;
  constructor(opts: S3Options) {
    this.opts = opts;
    this.aws = new AwsClient({ accessKeyId: opts.accessKeyId, secretAccessKey: opts.secretAccessKey, region: opts.region, service: 's3' });
    this.base = `${opts.endpoint.replace(/\/$/, '')}/${encodeURIComponent(opts.bucket)}`;
    this.partSize = opts.partSize ?? DEFAULT_PART;
  }

  private url(key: string, query = '') {
    return `${this.base}/${encodeKey(checkKey(key))}${query}`;
  }

  private async call(method: string, url: string, init: { headers?: Record<string, string>; body?: Uint8Array<ArrayBuffer> | string } = {}, ok: (s: number) => boolean = (s) => s >= 200 && s < 300) {
    const res = await this.aws.fetch(url, { method, headers: init.headers, body: init.body });
    if (!ok(res.status)) {
      const text = await res.text().catch(() => '');
      if (res.status === 404) throw new BlobError('not_found', 'no such blob');
      throw new BlobError('storage', `S3 ${method} ${res.status}: ${tag(text, 'Code') ?? ''} ${tag(text, 'Message') ?? ''}`.trim());
    }
    return res;
  }

  async put(key: string, body: BlobBody, opts: BlobPutOptions = {}): Promise<BlobPutResult> {
    const type = { 'content-type': opts.contentType || 'application/octet-stream' };
    const meter = new Meter(opts.maxBytes);
    let buf: Uint8Array[] = [];
    let buffered = 0;
    let uploadId: string | null = null;
    const etags: string[] = [];
    const flushPart = async () => {
      if (!uploadId) {
        const res = await this.call('POST', this.url(key, '?uploads'), { headers: type });
        uploadId = tag(await res.text(), 'UploadId') ?? null;
        if (!uploadId) throw new BlobError('storage', 'S3 did not start a multipart upload');
      }
      const n = etags.length + 1;
      const res = await this.call('PUT', this.url(key, `?partNumber=${n}&uploadId=${encodeURIComponent(uploadId)}`), { body: concat(buf, buffered) });
      etags.push(res.headers.get('etag') ?? '');
      buf = [];
      buffered = 0;
    };
    try {
      for await (const chunk of meter.pipe(body)) {
        buf.push(chunk);
        buffered += chunk.byteLength;
        if (buffered >= this.partSize) await flushPart();
      }
      if (!uploadId) {
        await this.call('PUT', this.url(key), { headers: type, body: concat(buf, buffered) });
      } else {
        if (buffered) await flushPart();
        const xml = `<CompleteMultipartUpload>${etags.map((e, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${xmlEscape(e)}</ETag></Part>`).join('')}</CompleteMultipartUpload>`;
        const res = await this.call('POST', this.url(key, `?uploadId=${encodeURIComponent(uploadId)}`), { headers: { 'content-type': 'application/xml' }, body: xml });
        // S3 may answer 200 with an <Error> body when completion fails late.
        const text = await res.text();
        if (text.includes('<Error>')) throw new BlobError('storage', `S3 complete failed: ${tag(text, 'Code') ?? ''}`);
      }
    } catch (e) {
      const id: string | null = uploadId;
      if (id) await this.aws.fetch(this.url(key, `?uploadId=${encodeURIComponent(id)}`), { method: 'DELETE' }).catch(() => {});
      throw e;
    }
    return meter.result();
  }

  async get(key: string, range?: ByteRange): Promise<ReadableStream<Uint8Array>> {
    const res = await this.call('GET', this.url(key), { headers: range ? { range: `bytes=${range.start}-${range.end}` } : {} });
    if (!res.body) throw new BlobError('storage', 'S3 returned no body');
    return res.body;
  }

  async head(key: string): Promise<BlobHead | null> {
    const res = await this.aws.fetch(this.url(key), { method: 'HEAD' });
    if (res.status === 404) return null;
    if (!res.ok) throw new BlobError('storage', `S3 HEAD ${res.status}`);
    return { size: Number(res.headers.get('content-length') ?? 0), contentType: res.headers.get('content-type') };
  }

  async delete(key: string): Promise<void> {
    await this.call('DELETE', this.url(key), {}, (s) => (s >= 200 && s < 300) || s === 404);
  }

  async commit(from: string, to: string): Promise<void> {
    const res = await this.call('PUT', this.url(to), { headers: { 'x-amz-copy-source': `/${encodeURIComponent(this.opts.bucket)}/${encodeKey(checkKey(from))}` } });
    const text = await res.text();
    if (text.includes('<Error>')) throw new BlobError(text.includes('NoSuchKey') ? 'not_found' : 'storage', `S3 copy failed: ${tag(text, 'Code') ?? ''}`);
    await this.delete(from);
  }
}
