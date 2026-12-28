/**
 * An upload to an entity created a moment ago (`tests/e2e/files.spec.ts`, “a task created a moment ago”):
 * the bytes wait until the parent's queued create is accepted by the server — before, `POST /v1/files?parent=` raced the
 * command queue and the server answered “This item is no longer available”. Cancel works while waiting.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { uploadFile } from '../src/attachments.tsx';
import { ApiError, SyncStore } from '../src/store.ts';

/** A stand-in for the browser's XHR: records what was opened and sent. */
class FakeXhr {
  static all: FakeXhr[] = [];
  url = '';
  sent = false;
  aborted = false;
  status = 0;
  responseText = '';
  withCredentials = false;
  private handlers = new Map<string, () => void>();
  upload = { addEventListener: () => undefined };
  constructor() {
    FakeXhr.all.push(this);
  }
  open(_method: string, url: string) {
    this.url = url;
  }
  setRequestHeader() {}
  addEventListener(name: string, fn: () => void) {
    this.handlers.set(name, fn);
  }
  send() {
    this.sent = true;
  }
  abort() {
    if (!this.url) return; // an unopened request fires nothing
    this.aborted = true;
    this.handlers.get('abort')?.();
  }
  answer(status: number, body: unknown) {
    this.status = status;
    this.responseText = JSON.stringify(body);
    this.handlers.get('load')?.();
  }
}

const ALEX = '00000000-0000-4000-8000-00000000a1e1';
const store = () => new SyncStore({ accountId: ALEX, tenantId: 't', space: 'acme' });
const file = new File(['minutes'], 'minutes.txt', { type: 'text/plain' });

beforeEach(() => {
  FakeXhr.all = [];
  vi.stubGlobal('XMLHttpRequest', FakeXhr);
});
afterEach(() => vi.unstubAllGlobals());

describe('uploadFile waits for its parent to reach the server', () => {
  it('a parent with no queued command: the bytes go at once', () => {
    const s = store();
    uploadFile(s, 'N1', file, () => undefined);
    expect(FakeXhr.all[0]!.sent).toBe(true);
    expect(FakeXhr.all[0]!.url).toContain('parent=N1');
  });

  it('an item whose create is still queued or in flight: nothing is sent until the server accepted it', async () => {
    const s = store();
    s.pending.push({ key: 'k', command: 'probe.item.create', input: { id: 'N1', title: 'Untitled' }, at: Date.now(), status: 'queued' });
    expect(s.isUnsent('N1')).toBe(true);
    const up = uploadFile(s, 'N1', file, () => undefined);
    expect(FakeXhr.all[0]!.sent).toBe(false);
    s.pending[0]!.status = 'sent';
    s.registerPredictors({}); // any store change is a chance to go
    expect(FakeXhr.all[0]!.sent).toBe(false);
    s.pending[0]!.status = 'acked';
    expect(s.isUnsent('N1')).toBe(false);
    expect(s.isPending('N1')).toBe(true); // acked, its change not streamed yet — the server knows it already
    s.registerPredictors({});
    expect(FakeXhr.all[0]!.sent).toBe(true);
    expect(FakeXhr.all[0]!.url).toContain('parent=N1');
    FakeXhr.all[0]!.answer(201, { id: 'F1' });
    await expect(up.done).resolves.toEqual({ id: 'F1' });
  });

  it('a command about another entity does not hold the upload', () => {
    const s = store();
    s.pending.push({ key: 'k', command: 'probe.item.create', input: { id: 'N2', title: 'Other' }, at: Date.now(), status: 'queued' });
    uploadFile(s, 'N1', file, () => undefined);
    expect(FakeXhr.all[0]!.sent).toBe(true);
  });

  it('the create was refused (rolled back): the upload goes and the server’s answer is the error', async () => {
    const s = store();
    s.pending.push({ key: 'k', command: 'probe.item.create', input: { id: 'N1', title: 'Untitled' }, at: Date.now(), status: 'sent' });
    const up = uploadFile(s, 'N1', file, () => undefined);
    s.pending = [];
    s.registerPredictors({});
    expect(FakeXhr.all[0]!.sent).toBe(true);
    FakeXhr.all[0]!.answer(404, { error: { code: 'not_found', message: 'This item is no longer available.' } });
    await expect(up.done).rejects.toMatchObject({ code: 'not_found' });
  });

  it('cancel while waiting: rejects as cancelled and never sends, even once the parent is accepted', async () => {
    const s = store();
    s.pending.push({ key: 'k', command: 'probe.item.create', input: { id: 'N1', title: 'Untitled' }, at: Date.now(), status: 'queued' });
    const up = uploadFile(s, 'N1', file, () => undefined);
    up.abort();
    await expect(up.done).rejects.toBeInstanceOf(ApiError);
    await expect(up.done).rejects.toMatchObject({ code: 'aborted' });
    s.pending[0]!.status = 'acked';
    s.registerPredictors({});
    expect(FakeXhr.all[0]!.sent).toBe(false);
  });
});
