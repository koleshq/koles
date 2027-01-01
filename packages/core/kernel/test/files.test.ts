/**
 * Files (ADR 0016 §1): upload → command → download through the HTTP surface, with the parent's rights. Another tenant and
 * a caller who cannot read the parent both get 404; the quota refuses before the entity is registered and leaves no blob;
 * the per-file limit cuts the stream; deleting / hiding the parent hides its files (sync, search, download); soft delete
 * and restore; download headers (HTML never inline, nosniff); search by name; ranges; idempotent retries.
 * Runs on the probe module + the profile's modules (tasks is in every profile); the FS adapter in a temp directory.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bootstrap, changes, DEV, DEV_EMAIL, FsBlobStore, Kernel, openapi, search, SPACE_HEADER, type FileData } from '../src/index.ts';
import probe from './probe/probe.ts';
import { boot, client, Jar, profileModules, together } from './harness.ts';

/** The files here are attached to tasks: a profile without them (core+messenger) skips the file. */
const withTasks = !process.env.KOLES_MODULES || process.env.KOLES_MODULES.split(',').includes('tasks');

type Who = { tenantId: string; actorId: string; source: 'api' };
const A: Who = { tenantId: DEV.acme, actorId: DEV.alex, source: 'api' };
const M: Who = { tenantId: DEV.acme, actorId: DEV.maria, source: 'api' };

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'koles-files-'));
const blobs = new FsBlobStore(root);
let sys: Awaited<ReturnType<typeof boot>>;
let c: ReturnType<typeof client>;
let alex: Jar;
let maria: Jar;
let bob: Jar;
let general: string;

const run = (who: Who, command: string, input: unknown) => sys.k.execute({ ...who, command, input }).then((r) => r.result as { id: string });
const text = (s: string) => new TextEncoder().encode(s);
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
/** Every object in the store (relative keys), to prove a refusal left nothing behind. */
const stored = () => (fs.existsSync(root) ? (fs.readdirSync(root, { recursive: true }) as string[]).filter((f) => fs.statSync(path.join(root, f)).isFile()).toSorted() : []);

/** A raw upload: the body is the file. `stream` = no Content-Length (chunked), as an API client might send. */
async function upload(k: Kernel | null, jar: Jar, space: string, parent: string, name: string, body: Uint8Array | ReadableStream<Uint8Array>, type = 'text/plain', extra: Record<string, string> = {}) {
  const http = k ? client(k).http : c.http;
  const headers: Record<string, string> = { origin: sys.k.publicUrl, cookie: jar.header, [SPACE_HEADER]: space, 'content-type': type, ...extra };
  if (body instanceof Uint8Array) headers['content-length'] = String(body.byteLength);
  const res = await http.app.request(`/v1/files?parent=${parent}&name=${encodeURIComponent(name)}`, { method: 'POST', headers, body, duplex: 'half' } as RequestInit);
  return { status: res.status, body: (await res.json()) as { id: string; size: number; sha256: string; seq: number | null; error?: { code: string } } };
}

async function download(jar: Jar, id: string, query = '', headers: Record<string, string> = {}) {
  const res = await c.http.app.request(`/v1/files/${id}${query}`, { headers: { origin: sys.k.publicUrl, cookie: jar.header, ...headers } });
  return { res, bytes: new Uint8Array(await res.arrayBuffer()) };
}

const newTask = async (who: Who, title: string, projectId: string | null = general) => (await run(who, 'tasks.task.create', { title, projectId })).id;
const filesOf = async (who: Who, parent: string) =>
  (await bootstrap(sys.k, who.tenantId, who.actorId)).entities.filter((e) => e.type === 'core.file' && (e.data as unknown as FileData).parentId === parent);

beforeAll(async () => {
  sys = await boot('koles_test_files', [probe, ...(await profileModules())], { events: false, blobs });
  c = client(sys.k);
  [alex, maria, bob] = [await c.signIn(DEV_EMAIL.alex), await c.signIn(DEV_EMAIL.maria), await c.signIn(DEV_EMAIL.bob)];
  general = (await sys.admin.query(`select id from core.entity where tenant_id = $1 and type = 'tasks.project'`, [DEV.acme])).rows[0]?.id; // none without tasks (its cases skip)
});
afterAll(async () => {
  await c?.close();
  await sys?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!withTasks)('upload and download', () => {
  it('Alex attaches a file to a public task; Maria sees it in sync and downloads the same bytes', async () => {
    const task = await newTask(A, 'Contract review');
    const bytes = text('hello, attachments\n'.repeat(100));
    const up = await upload(null, alex, 'acme', task, 'contract v2.txt', bytes);
    expect(up.status).toBe(201);
    expect(up.body).toMatchObject({ size: bytes.byteLength, sha256: sha(bytes) });
    expect(up.body.seq).toBeGreaterThan(0);

    const [f] = await filesOf(M, task);
    expect(f).toMatchObject({ id: up.body.id, type: 'core.file', module: 'core', title: 'contract v2.txt' });
    expect(f!.data).toMatchObject({ parentId: task, parentType: 'tasks.task', parentModule: 'tasks', name: 'contract v2.txt', mime: 'text/plain', size: bytes.byteLength, ownerId: DEV.alex });

    const { res, bytes: got } = await download(maria, up.body.id);
    expect(res.status).toBe(200);
    expect(sha(got)).toBe(sha(bytes));
    expect(res.headers.get('content-length')).toBe(String(bytes.byteLength));
    // Stored under the tenant's final key, nothing left in tmp/.
    expect(stored()).toContain(path.join('t', DEV.acme, up.body.id));
    expect(stored().filter((k) => k.startsWith('tmp'))).toEqual([]);
  });

  it('another tenant gets 404 for the direct link, and cannot attach to a foreign entity', async () => {
    const task = await newTask(A, 'Acme secret plan');
    const up = await upload(null, alex, 'acme', task, 'plan.txt', text('acme only'));
    const { res, bytes } = await download(bob, up.body.id);
    expect(res.status).toBe(404);
    expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual({ error: { code: 'not_found', message: 'file not found' } });
    expect((await download(bob, up.body.id, `?account=${DEV.bob}`)).res.status).toBe(404);
    // Bob in his own space, pointing at Acme's task: the parent does not exist there.
    expect((await upload(null, bob, 'globex', task, 'x.txt', text('x'))).status).toBe(404);
    // Signed out → 401 before anything about the file is looked up; an unknown id → 404.
    expect((await download(new Jar(), up.body.id)).res.status).toBe(401);
    expect((await download(alex, randomUUID())).res.status).toBe(404);
    expect((await download(alex, 'not-a-uuid')).res.status).toBe(404);
  });

  it('the same tenant without read right on the parent gets 404 (Alex’s private task, Maria asks)', async () => {
    const task = await newTask(A, 'Alex private salary notes', null);
    const up = await upload(null, alex, 'acme', task, 'salary.txt', text('private'));
    expect(up.status).toBe(201);
    expect((await download(alex, up.body.id)).res.status).toBe(200);
    expect((await download(maria, up.body.id)).res.status).toBe(404);
    expect(await filesOf(M, task)).toEqual([]);
    expect((await search(sys.k, DEV.acme, DEV.maria, { q: 'salary.txt' })).map((h) => h.id)).not.toContain(up.body.id);
    // Maria cannot attach to it either: she cannot see it → 404, not 403.
    expect((await upload(null, maria, 'acme', task, 'm.txt', text('m'))).status).toBe(404);
  });

  it('attaching needs the parent’s edit right: a guest without it gets 403', async () => {
    const guest = randomUUID();
    await sys.admin.query(`insert into core.account (id, email, name, email_verified) values ($1, 'gus@acme.test', 'Gus', true)`, [guest]);
    await sys.admin.query(`insert into core.membership (tenant_id, account_id, role) values ($1, $2, 'guest')`, [DEV.acme, guest]);
    const item = await run(A, 'probe.item.create', { title: 'Probe with files' });
    const gus = await c.signIn('gus@acme.test');
    const before = stored();
    const r = await upload(null, gus, 'acme', item.id, 'g.txt', text('g'));
    expect(r.status).toBe(403);
    expect(r.body.error?.code).toBe('forbidden');
    expect(stored()).toEqual(before);
    // Alex (owner, has `write` = the probe item's declared edit action) may.
    expect((await upload(null, alex, 'acme', item.id, 'a.txt', text('a'))).status).toBe(201);
    // The create command is the upload endpoint's alone.
    expect((await c.json(alex, 'POST', '/v1/commands/core.file.create', { input: {} }, 'acme')).status).toBe(404);
  });
});

describe.skipIf(!withTasks)('limits', () => {
  it('quota: refused before the entity is registered, and the blob is deleted', async () => {
    const task = await newTask(A, 'Quota task');
    const { usedBytes } = (await c.json(alex, 'GET', '/v1/files/usage', undefined, 'acme')).body as { usedBytes: number };
    const small = new Kernel({ db: sys.db, modules: sys.k.localModules, internalSecret: 'test-secret', blobs, files: { quotaBytes: usedBytes + 100 } });
    const before = stored();
    const entitiesBefore = Number((await sys.admin.query(`select count(*) from core.entity where type = 'core.file'`)).rows[0].count);

    // No Content-Length (a chunked body): the bytes are stored first, then the command refuses → blob removed.
    const body = new ReadableStream<Uint8Array>({
      start(ctl) {
        ctl.enqueue(new Uint8Array(150));
        ctl.close();
      },
    });
    const r = await upload(small, alex, 'acme', task, 'big.bin', body, 'application/octet-stream');
    expect(r.status).toBe(413);
    expect(r.body.error?.code).toBe('quota_exceeded');
    expect(stored()).toEqual(before);
    expect(Number((await sys.admin.query(`select count(*) from core.entity where type = 'core.file'`)).rows[0].count)).toBe(entitiesBefore);
    expect((await sys.admin.query(`select count(*) from core.file where parent_id = $1`, [task])).rows[0].count).toBe('0');
    // With Content-Length the refusal comes before a byte is read.
    expect((await upload(small, alex, 'acme', task, 'big.bin', new Uint8Array(150))).body.error?.code).toBe('quota_exceeded');
    // What still fits is accepted.
    expect((await upload(small, alex, 'acme', task, 'fits.bin', new Uint8Array(100))).status).toBe(201);
  });

  it('file_too_large cuts the stream off: the rest of the body is not read and nothing is stored', async () => {
    const task = await newTask(A, 'Limit task');
    const small = new Kernel({ db: sys.db, modules: sys.k.localModules, internalSecret: 'test-secret', blobs, files: { maxBytes: 64 * 1024 } });
    const before = stored();
    const total = 1024 * 1024;
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(ctl) {
        if (pulled >= total) return ctl.close();
        pulled += 16 * 1024;
        ctl.enqueue(new Uint8Array(16 * 1024));
      },
    });
    const r = await upload(small, alex, 'acme', task, 'huge.bin', body, 'application/octet-stream');
    expect(r.status).toBe(413);
    expect(r.body.error?.code).toBe('file_too_large');
    expect(pulled).toBeLessThan(total / 2);
    expect(stored()).toEqual(before);
    // Declared too large → refused up front.
    expect((await upload(small, alex, 'acme', task, 'huge.bin', new Uint8Array(64 * 1024 + 1))).body.error?.code).toBe('file_too_large');
    expect((await upload(small, alex, 'acme', task, 'ok.bin', new Uint8Array(64 * 1024))).status).toBe(201);
  });
});

describe.skipIf(!withTasks)('the parent decides visibility', () => {
  it('deleting the parent hides its files: download 404, gone from bootstrap, sync and search', async () => {
    const task = await newTask(A, 'Doomed task');
    const up = await upload(null, alex, 'acme', task, 'doomed-report.pdf', text('%PDF-1.4'), 'application/pdf');
    const cursor = (await bootstrap(sys.k, DEV.acme, DEV.maria)).cursor;
    expect((await search(sys.k, DEV.acme, DEV.alex, { q: 'doomed-report' })).map((h) => h.id)).toContain(up.body.id);

    await run(A, 'tasks.task.delete', { id: task });
    expect((await download(alex, up.body.id)).res.status).toBe(404);
    expect(await filesOf(A, task)).toEqual([]);
    expect((await changes(sys.k, DEV.acme, DEV.maria, cursor)).changes).toContainEqual({ seq: expect.any(Number), op: 'delete', id: up.body.id, type: 'core.file' });
    expect((await search(sys.k, DEV.acme, DEV.alex, { q: 'doomed-report' })).map((h) => h.id)).not.toContain(up.body.id);
  });

  it('making the parent private hides the file from those who lose the parent, live', async () => {
    const task = await newTask(A, 'Soon private');
    const up = await upload(null, alex, 'acme', task, 'shared.txt', text('s'));
    expect((await download(maria, up.body.id)).res.status).toBe(200);
    const cursor = (await bootstrap(sys.k, DEV.acme, DEV.maria)).cursor;
    await run(A, 'tasks.task.update', { id: task, projectId: null });
    expect((await download(maria, up.body.id)).res.status).toBe(404);
    expect((await download(alex, up.body.id)).res.status).toBe(200);
    expect((await changes(sys.k, DEV.acme, DEV.maria, cursor)).changes.some((ch) => ch.op === 'delete' && ch.id === up.body.id)).toBe(true);
    // Assigning Maria gives the task — and its file — back to her.
    await run(A, 'tasks.task.update', { id: task, assigneeId: DEV.maria });
    expect((await download(maria, up.body.id)).res.status).toBe(200);
    expect(await filesOf(M, task)).toHaveLength(1);
  });

  it('search finds a file by its name, with the type filter', async () => {
    const task = await newTask(A, 'Budget');
    const up = await upload(null, alex, 'acme', task, 'Quarterly budget forecast.xlsx', text('x'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    const hits = await search(sys.k, DEV.acme, DEV.maria, { q: 'forecast', types: ['core.file'] });
    expect(hits).toEqual([expect.objectContaining({ id: up.body.id, type: 'core.file', module: 'core', title: 'Quarterly budget forecast.xlsx' })]);
    expect((await search(sys.k, DEV.acme, DEV.maria, { q: 'forcast' })).map((h) => h.id)).toContain(up.body.id); // typo → trigrams
    expect(await search(sys.k, DEV.globex, DEV.bob, { q: 'forecast' })).toEqual([]);
  });
});

describe.skipIf(!withTasks)('delete and restore', () => {
  it('soft delete through /v1/commands, restore within 30 days, the quota counts live files only', async () => {
    const task = await newTask(A, 'Restore me');
    const bytes = text('restorable');
    const up = await upload(null, alex, 'acme', task, 'r.txt', bytes);
    const used = async () => ((await c.json(alex, 'GET', '/v1/files/usage', undefined, 'acme')).body as { usedBytes: number }).usedBytes;
    const u0 = await used();

    const del = await c.json(maria, 'POST', '/v1/commands/core.file.delete', { input: { id: up.body.id } }, 'acme');
    expect(del.status).toBe(200);
    expect(del.body.seq).toBeGreaterThan(0);
    expect(await filesOf(M, task)).toEqual([]);
    expect((await download(alex, up.body.id)).res.status).toBe(404);
    expect(await used()).toBe(u0 - bytes.byteLength);
    expect(stored()).toContain(path.join('t', DEV.acme, up.body.id)); // bytes kept for restore (until file.purge)
    expect((await c.json(maria, 'POST', '/v1/commands/core.file.delete', { input: { id: up.body.id } }, 'acme')).status).toBe(404);

    const res = await c.json(alex, 'POST', '/v1/commands/core.file.restore', { input: { id: up.body.id } }, 'acme');
    expect(res.status).toBe(200);
    expect(await filesOf(M, task)).toHaveLength(1);
    expect(sha((await download(maria, up.body.id)).bytes)).toBe(sha(bytes));
    expect(await used()).toBe(u0);

    // After 30 days a deleted file cannot come back.
    await run(A, 'core.file.delete', { id: up.body.id });
    await sys.admin.query(`update core.file set deleted_at = now() - interval '31 days' where id = $1`, [up.body.id]);
    expect((await c.json(alex, 'POST', '/v1/commands/core.file.restore', { input: { id: up.body.id } }, 'acme')).status).toBe(404);
  });

  it('Bob (another tenant) cannot delete or restore Acme’s file', async () => {
    const task = await newTask(A, 'Not Bob’s');
    const up = await upload(null, alex, 'acme', task, 'nb.txt', text('n'));
    expect((await c.json(bob, 'POST', '/v1/commands/core.file.delete', { input: { id: up.body.id } }, 'globex')).status).toBe(404);
    expect((await download(alex, up.body.id)).res.status).toBe(200);
  });
});

const purge = () => sys.k.runCoreJob('file.purge', { tenantId: DEV.acme });
const blobOf = (id: string) => path.join('t', DEV.acme, id);

describe.skipIf(!withTasks)('file.purge', () => {
  it('erases the bytes and the row of a file deleted over 30 days ago, and nothing else', async () => {
    const task = await newTask(A, 'Purge');
    const ids: string[] = [];
    for (const n of ['live', 'recent', 'old']) ids.push((await upload(null, alex, 'acme', task, `${n}.txt`, text(n))).body.id);
    await run(A, 'core.file.delete', { id: ids[1] });
    await run(A, 'core.file.delete', { id: ids[2] });
    await sys.admin.query(`update core.file set deleted_at = now() - interval '29 days' where id = $1`, [ids[1]]);
    await sys.admin.query(`update core.file set deleted_at = now() - interval '31 days' where id = $1`, [ids[2]]);
    expect((await purge()).failed).toEqual([]);
    expect(ids.map((id) => stored().includes(blobOf(id)))).toEqual([true, true, false]);
    const left = new Set((await sys.admin.query(`select id from core.file where id = any($1)`, [ids])).rows.map((r) => r.id as string));
    expect(ids.map((id) => left.has(id))).toEqual([true, true, false]);
    expect((await download(alex, ids[2]!)).res.status).toBe(404);
    await run(A, 'core.file.restore', { id: ids[1] });
    expect((await download(alex, ids[1]!)).res.status).toBe(200);
  });

  it('removes an upload a crash left in tmp/, but not one that may still be running', async () => {
    const tmp = path.join(root, 'tmp');
    fs.mkdirSync(tmp, { recursive: true });
    const [stale, fresh] = [path.join(tmp, `${randomUUID()}.part-x`), path.join(tmp, randomUUID())];
    for (const f of [stale, fresh]) fs.writeFileSync(f, 'half');
    fs.utimesSync(stale, new Date(Date.now() - 25 * 3_600_000), new Date(Date.now() - 25 * 3_600_000));
    await purge();
    expect([fs.existsSync(stale), fs.existsSync(fresh)]).toEqual([false, true]);
    fs.rmSync(fresh);
  });

  it('uploading and deleting in a circle stops at one more quota', async () => {
    const task = await newTask(A, 'Circle');
    const sum = (await sys.admin.query(`select coalesce(sum(size) filter (where deleted_at is null), 0)::int as live, coalesce(sum(size), 0)::int as total from core.file where tenant_id = $1`, [DEV.acme])).rows[0] as { live: number; total: number };
    const quotaBytes = 2 * sum.total + 1000;
    const small = new Kernel({ db: sys.db, modules: sys.k.localModules, internalSecret: 'test-secret', blobs, files: { quotaBytes } });
    const half = new Uint8Array(Math.floor(quotaBytes / 2));
    let done = 0;
    let refused: string | undefined;
    while (done < 10 && !refused) {
      const r = await upload(small, alex, 'acme', task, 'circle.bin', half);
      if (r.status === 201) await run(A, 'core.file.delete', { id: r.body.id });
      else refused = r.body.error?.code;
      done++;
    }
    expect(refused).toBe('quota_exceeded');
  });
});

describe.skipIf(!withTasks)('download headers', () => {
  it('HTML is always an attachment, with nosniff and a sandbox CSP', async () => {
    const task = await newTask(A, 'Headers');
    const up = await upload(null, alex, 'acme', task, 'evil.html', text('<script>alert(1)</script>'), 'text/html');
    const { res } = await download(alex, up.body.id);
    expect(res.headers.get('content-type')).toBe('text/html');
    expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="evil.html"/);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toContain('sandbox');
    const svg = await upload(null, alex, 'acme', task, 'logo.svg', text('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/svg+xml');
    expect((await download(alex, svg.body.id)).res.headers.get('content-disposition')).toMatch(/^attachment/);
  });

  it('raster images are inline unless ?download=1; a non-ASCII name is encoded; ranges and ETag work', async () => {
    const task = await newTask(A, 'Images');
    const png = new Uint8Array(1000).map((_, i) => i & 0xff);
    const up = await upload(null, alex, 'acme', task, 'Схема офиса.png', png, 'image/png');
    const inline = await download(alex, up.body.id);
    expect(inline.res.headers.get('content-disposition')).toBe(`inline; filename="_____ _____.png"; filename*=UTF-8''${encodeURIComponent('Схема офиса.png')}`);
    expect((await download(alex, up.body.id, '?download=1')).res.headers.get('content-disposition')).toMatch(/^attachment/);

    const part = await download(alex, up.body.id, '', { range: 'bytes=100-199' });
    expect(part.res.status).toBe(206);
    expect(part.res.headers.get('content-range')).toBe('bytes 100-199/1000');
    expect(part.bytes).toEqual(png.slice(100, 200));
    expect((await download(alex, up.body.id, '', { range: 'bytes=-10' })).bytes).toEqual(png.slice(990));
    expect((await download(alex, up.body.id, '', { range: 'bytes=5000-' })).res.status).toBe(416);
    expect((await download(alex, up.body.id, '', { 'if-none-match': `"${up.body.sha256}"` })).res.status).toBe(304);
    // A malformed declared type is stored as octet-stream.
    const odd = await upload(null, alex, 'acme', task, 'odd', text('?'), 'not a type');
    expect((await download(alex, odd.body.id)).res.headers.get('content-type')).toBe('application/octet-stream');
  });
});

describe.skipIf(!withTasks)('protocol', () => {
  it('a retry with the same idempotency key registers one file and keeps one blob', async () => {
    const task = await newTask(A, 'Retry');
    const key = randomUUID();
    const a = await upload(null, alex, 'acme', task, 'once.txt', text('once'), 'text/plain', { 'idempotency-key': key });
    const before = stored();
    const b = await upload(null, alex, 'acme', task, 'once.txt', text('once'), 'text/plain', { 'idempotency-key': key });
    expect(b.body.id).toBe(a.body.id);
    expect(stored()).toEqual(before);
    expect(await filesOf(A, task)).toHaveLength(1);
  });

  it('two uploads at once with one idempotency key: one file, one answer, one blob', async () => {
    const task = await newTask(A, 'Twice at once');
    const before = stored().length;
    const key = randomUUID();
    const send = () => upload(null, alex, 'acme', task, 'both.txt', text('both'), 'text/plain', { 'idempotency-key': key });
    const answers = (await together(sys, DEV.acme, send, send)).map((r) => (r.status === 'fulfilled' ? r.value : r.reason) as Awaited<ReturnType<typeof upload>>);
    expect(answers.map((a) => a.status)).toEqual([201, 201]);
    expect(answers[1]!.body.id).toBe(answers[0]!.body.id);
    expect(await filesOf(A, task)).toHaveLength(1);
    // the second had moved its bytes to their final place before it learned of the first
    expect(stored()).toHaveLength(before + 1);
    expect(stored().filter((f) => f.endsWith(answers[0]!.body.id))).toHaveLength(1);
  });

  it('OpenAPI describes the file endpoints, search and the core file commands', () => {
    const spec = openapi(sys.k.manifests()) as { paths: Record<string, Record<string, unknown>> };
    for (const p of ['/v1/files', '/v1/files/{id}', '/v1/files/usage', '/v1/search', '/v1/commands/core.file.delete', '/v1/commands/core.file.restore']) expect(spec.paths).toHaveProperty([p]);
    expect(spec.paths).not.toHaveProperty(['/v1/commands/core.file.create']);
  });
});
