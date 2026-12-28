/**
 * messenger M4 against a real Postgres (plan § M4, D30, D39, D40; ADR 0018 §4):
 *   voice    an audio/webm upload on a message is transcribed right after (the core's fake `Transcriber`), the transcript
 *            is found by search and reaches the AI context — in the message's rights only; its author corrects it (manual),
 *            nobody else may; a repeated upload never overwrites what the author wrote.
 *   forward  a new message with a link, never a copy: readers of the target see that it is a forward, the original only in
 *            their own rights (the edge and the text stay hidden from who cannot see it); not into an archived channel or
 *            one the forwarder is not in; a forward of a forward points at the first original; one undo takes it all back.
 *   status   out of office with an end; the job `status-expire` clears it at its end.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrap, buildContext, DEV, DEV_EMAIL, entityById, FsBlobStore, KolesError, page, search, SPACE_HEADER, type Source } from '@koles/core';
import messenger from '../src/server.ts';
import { FORWARD, FORWARDED, STATUS, statusLine, untilLabel, type ForwardData, type StatusData } from '../src/shared.ts';
import { forwardSteps, forwardTargets } from '../src/client/forward.tsx';
import { barsOf, placeholderBars } from '../src/client/voice-player.tsx';
import { clearAt } from '../src/client/status.tsx';
import { micError, recordingType } from '../src/client/voice-recorder.tsx';
import { statusesOf, type Channel } from '../src/client/model.ts';
import { wordsOf } from '../src/client/extract.tsx';
import { looksLike } from '../src/domain/suggest.ts';
import type { FileEntity } from '@koles/client';
import { boot, client, until, type Jar } from '../../../core/kernel/test/harness.ts';

type Sys = Awaited<ReturnType<typeof boot>>;
type Who = { tenantId: string; actorId: string; source: Source };
const A: Who = { tenantId: DEV.acme, actorId: DEV.alex, source: 'ui' };
const M: Who = { tenantId: DEV.acme, actorId: DEV.maria, source: 'ui' };

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'koles-m4-'));
let sys: Sys;
let c: ReturnType<typeof client>;
let alex: Jar;

// oxlint-disable-next-line typescript/no-explicit-any -- command results are loosely typed on purpose here
const run = async (who: Who, command: string, input: unknown): Promise<any> => (await sys.k.execute({ ...who, command, input })).result;
const fails = async (who: Who, command: string, input: unknown) => {
  try {
    await run(who, command, input);
  } catch (e) {
    if (e instanceof KolesError) return e.code;
    throw e;
  }
  throw new Error(`${command} unexpectedly succeeded`);
};
const post = async (who: Who, discussionId: string, body: string) => (await run(who, 'core.message.post', { id: randomUUID(), discussionId, body })).id as string;
const fileRow = async (id: string) => (await sys.admin.query(`select transcript, transcript_by from core.file where id = $1`, [id])).rows[0] as { transcript: string | null; transcript_by: string | null };

async function upload(jar: Jar, parent: string, name: string, bytes: Uint8Array, type: string, query = '', key?: string) {
  const headers: Record<string, string> = { origin: sys.k.publicUrl, cookie: jar.header, [SPACE_HEADER]: 'acme', 'content-type': type, 'content-length': String(bytes.byteLength), ...(key ? { 'idempotency-key': key } : {}) };
  const res = await c.http.app.request(`/v1/files?parent=${parent}&name=${encodeURIComponent(name)}${query}`, { method: 'POST', headers, body: bytes, duplex: 'half' } as RequestInit);
  return { status: res.status, body: (await res.json()) as { id: string; error?: { code: string } } };
}

const ch = (x: Partial<Channel>): Channel => ({ id: 'c', kind: 'channel', name: 'x', topic: '', isPrivate: false, mode: 'chat', discussionId: 'd', memberIds: ['me'], createdBy: 'me', createdAt: '', archived: false, lastMessageAt: null, read: null, unread: 0, mine: true, ...x });
const statusOf = async (who: string) =>
  (await bootstrap(sys.k, DEV.acme, DEV.alex)).entities.find((e) => e.type === STATUS && (e.data as unknown as StatusData).accountId === who)?.data as unknown as StatusData | undefined;
const aStatus = (end: string | null) => ({ data: { accountId: 'x', emoji: '', text: 'x', until: end, away: false, updatedAt: '' } });

let general: { id: string; discussionId: string };
let secret: { id: string; discussionId: string };

beforeAll(async () => {
  sys = await boot('koles_test_messenger_m4', [messenger], { blobs: new FsBlobStore(root) });
  c = client(sys.k);
  alex = await c.signIn(DEV_EMAIL.alex);
  general = (await sys.k.query({ tenantId: DEV.acme, actorId: DEV.alex, command: 'messenger.channel.find', input: { name: 'general' } })) as typeof general;
  await run(M, 'messenger.channel.join', { id: general.id });
  secret = await run(A, 'messenger.channel.create', { name: 'm4-secret', isPrivate: true });
});
afterAll(async () => {
  await c?.close();
  await sys?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('voice messages (D40, ADR 0018 §4)', () => {
  it('an audio upload is transcribed right after; the transcript is searched and in the AI context — in the message’s rights', async () => {
    const msg = await post(A, secret.discussionId, '');
    const up = await upload(alex, msg, 'Voice message.webm', new Uint8Array(12_000).fill(7), 'audio/webm', '&durationMs=3200');
    expect(up.status).toBe(201);
    const f = await until(async () => {
      const r = await fileRow(up.body.id);
      return r?.transcript ? r : null;
    });
    expect(f.transcript_by).toBe('fake');
    expect(f.transcript).toContain('0:03'); // the recorder's length, not the size's estimate
    // the snapshot carries it (live to every reader)
    const snap = (await bootstrap(sys.k, DEV.acme, DEV.alex)).entities.find((e) => e.id === up.body.id);
    expect(snap?.data).toMatchObject({ mime: 'audio/webm', transcriptBy: 'fake', parentId: msg });
    // the author says what was really said: manual, found by search and the AI — by Alex, never by Maria (not in the channel)
    const word = `quokka${randomUUID().slice(0, 6)}`;
    await run(A, 'core.file.setTranscript', { id: up.body.id, transcript: `We ship the ${word} build on Friday` });
    expect((await fileRow(up.body.id)).transcript_by).toBe('manual');
    expect((await search(sys.k, DEV.acme, DEV.alex, { q: word })).map((h) => h.id)).toContain(up.body.id);
    expect((await search(sys.k, DEV.acme, DEV.maria, { q: word })).map((h) => h.id)).not.toContain(up.body.id);
    const ctx = async (who: string) => (await buildContext(sys.k, { tenantId: DEV.acme, actorId: who, text: `${word} build`, today: '2026-09-29' })).candidates.map((x) => x.id);
    expect(await ctx(DEV.alex)).toContain(up.body.id);
    expect(await ctx(DEV.maria)).not.toContain(up.body.id);
    // only the author corrects it
    await run(A, 'messenger.member.add', { id: secret.id, accountId: DEV.maria });
    expect(await fails(M, 'core.file.setTranscript', { id: up.body.id, transcript: 'mine now' })).toBe('forbidden');
    expect((await search(sys.k, DEV.acme, DEV.maria, { q: word })).map((h) => h.id)).toContain(up.body.id); // in the channel now
    await run(A, 'messenger.member.remove', { id: secret.id, accountId: DEV.maria });
  });

  it('a repeated upload (the same key) does not overwrite the author’s text; a non-audio file gets no transcript', async () => {
    const msg = await post(A, general.discussionId, '');
    const key = randomUUID();
    const bytes = new Uint8Array(4000).fill(1);
    const up = await upload(alex, msg, 'Voice message.webm', bytes, 'audio/webm', '', key);
    await until(async () => (await fileRow(up.body.id))?.transcript);
    await run(A, 'core.file.setTranscript', { id: up.body.id, transcript: 'what I said' });
    const again = await upload(alex, msg, 'Voice message.webm', bytes, 'audio/webm', '', key);
    expect(again.body.id).toBe(up.body.id);
    await new Promise((r) => setTimeout(r, 300));
    expect(await fileRow(up.body.id)).toEqual({ transcript: 'what I said', transcript_by: 'manual' });
    const doc = await upload(alex, msg, 'notes.txt', new TextEncoder().encode('text'), 'text/plain');
    await new Promise((r) => setTimeout(r, 300));
    expect((await fileRow(doc.body.id)).transcript).toBeNull();
  });

  it('the extract chip reads a voice note’s transcript as its words (the server’s extraction does too)', () => {
    const voice = { id: 'f', data: { mime: 'audio/webm', transcript: 'Maria, can you review the pricing deck by Friday?' } } as unknown as FileEntity;
    const doc = { id: 'd', data: { mime: 'text/plain', transcript: 'ignored' } } as unknown as FileEntity;
    expect(wordsOf('', [voice, doc])).toBe('Maria, can you review the pricing deck by Friday?');
    expect(wordsOf('FYI', [voice])).toBe('FYI\n\nMaria, can you review the pricing deck by Friday?');
    expect(looksLike(wordsOf('', [voice]))?.kind).toBe('task');
    expect(looksLike('')).toBeNull();
  });

  it('the player’s waveform and the recorder’s type are steady', () => {
    expect(placeholderBars('x')).toEqual(placeholderBars('x'));
    const bars = barsOf(new Float32Array([0, 0.5, -0.5, 1, -1, 0.1, 0, 0]), 4);
    expect(bars).toHaveLength(4);
    expect(Math.max(...bars)).toBe(1);
    expect(recordingType((t) => t.includes('opus'))).toBe('audio/webm;codecs=opus');
    expect(recordingType(() => false)).toBe('audio/webm');
    expect(micError({ name: 'NotAllowedError' })).toMatch(/blocked/);
  });
});

describe('forwarding (mod-messenger «Размещение ≠ доступ», D39)', () => {
  it('a forward links the original; who cannot see it learns only that it is a forward', async () => {
    const word = `wombat${randomUUID().slice(0, 6)}`;
    const src = await post(A, secret.discussionId, `The ${word} numbers are in`);
    const r = await run(A, 'messenger.message.forward', { sourceId: src, channelId: general.id, note: 'FYI' });
    const fwd = (await bootstrap(sys.k, DEV.acme, DEV.maria)).entities.find((e) => e.type === FORWARD && (e.data as unknown as ForwardData).messageId === r.id);
    expect(fwd?.data).toMatchObject({ sourceId: src, sourceChannelId: secret.id, channelId: general.id, createdBy: DEV.alex });
    // the new message is the forwarder's line only — no copy of the original's text
    const m = await entityById(sys.k, DEV.acme, DEV.maria, r.id);
    expect(m?.data).toMatchObject({ body: 'FYI', authorId: DEV.alex });
    expect(JSON.stringify(m)).not.toContain(word);
    expect(await entityById(sys.k, DEV.acme, DEV.maria, src)).toBeNull();
    expect((await search(sys.k, DEV.acme, DEV.maria, { q: word })).length).toBe(0);
    // the edge (with the page of the lazy message): Alex (sees both ends) has it, Maria (not the original) does not
    const edge = (who: string) => page(sys.k, DEV.acme, who, { type: 'core.message', aclRef: general.discussionId }).then((p) => p.relations.filter((x) => x.type === FORWARDED && x.fromId === r.id));
    expect((await edge(DEV.alex)).map((x) => x.toId)).toEqual([src]);
    expect(await edge(DEV.maria)).toEqual([]);
  });

  it('a forward of a forward points at the first original; not into an archived channel nor one I am not in', async () => {
    const src = await post(A, general.discussionId, 'origin story');
    const first = await run(A, 'messenger.message.forward', { sourceId: src, channelId: secret.id });
    const second = await run(A, 'messenger.message.forward', { sourceId: first.id, channelId: general.id });
    expect(second.sourceId).toBe(src);
    const archived = await run(A, 'messenger.channel.create', { name: 'm4-old' });
    await run(A, 'messenger.channel.archive', { id: archived.id });
    expect(await fails(A, 'messenger.message.forward', { sourceId: src, channelId: archived.id })).toBe('conflict');
    expect(await fails(M, 'messenger.message.forward', { sourceId: src, channelId: secret.id })).toBe('not_found'); // Maria does not see it
    const notIn = await run(A, 'messenger.channel.create', { name: 'm4-not-maria' });
    expect(await fails(M, 'messenger.message.forward', { sourceId: src, channelId: notIn.id })).toBe('forbidden');
    const hidden = await post(A, secret.discussionId, 'not for Maria');
    expect(await fails(M, 'messenger.message.forward', { sourceId: hidden, channelId: general.id })).toBe('not_found');
  });

  it('one undo takes back the message, the forward and the edge', async () => {
    const src = await post(A, general.discussionId, 'undo me');
    const b = await sys.k.executeBatch({ ...A, steps: [{ command: 'messenger.message.forward', input: { sourceId: src, channelId: secret.id } }] });
    const { id, forwardId } = b.results[0] as { id: string; forwardId: string };
    const u = await sys.k.undo({ tenantId: DEV.acme, actorId: DEV.alex, txId: b.txId });
    expect(u.conflicts).toEqual([]);
    const gone = (await sys.admin.query(`select id, deleted_at from core.entity where id = any($1::uuid[])`, [[id, forwardId]])).rows;
    expect(gone.every((x) => x.deleted_at !== null)).toBe(true);
    expect((await sys.admin.query(`select count(*)::int as n from core.relation where from_id = $1 and deleted_at is null`, [id])).rows[0].n).toBe(0);
  });

  it('the dialog offers my live conversations and people without a DM; a person gets a DM opened in the same batch', () => {
    const me = { account: { id: 'me' }, members: [{ id: 'me', name: 'Me', email: 'me@x', role: 'member' }, { id: 'p', name: 'Pat', email: 'p@x', role: 'member' }, { id: 'g', name: 'Gus', email: 'g@x', role: 'guest' }] } as never;
    const list = [ch({ id: 'a', name: 'alpha' }), ch({ id: 'b', name: 'beta', archived: true }), ch({ id: 'n', name: 'notmine', mine: false })];
    expect(forwardTargets(list, me, '').map((t) => t.label)).toEqual(['#alpha', 'Pat']);
    expect(forwardTargets(list, me, '#al').map((t) => t.label)).toEqual(['#alpha']);
    const toPat = forwardSteps('src', { personId: 'p' }, list, 'me', ' hi ');
    expect(toPat.steps.map((s) => s.command)).toEqual(['messenger.dm.open', 'messenger.message.forward']);
    expect(toPat.steps[1]!.input).toMatchObject({ sourceId: 'src', channelId: toPat.channelId, note: 'hi' });
    expect(forwardSteps('src', { channelId: 'a' }, list, 'me').steps.map((s) => s.command)).toEqual(['messenger.message.forward']);
  });
});

describe('status: out of office, its end (D30)', () => {
  it('away with an end; the end must be ahead; the job clears it when it comes, live', async () => {
    expect(await fails(M, 'messenger.status.set', { text: 'Gone', away: true, until: new Date(Date.now() - 60_000).toISOString() })).toBe('bad_input');
    const end = new Date(Date.now() + 3 * 86_400_000).toISOString();
    await run(M, 'messenger.status.set', { emoji: '🌴', text: '', away: true, until: end });
    expect(await statusOf(DEV.maria)).toMatchObject({ away: true, until: end });
    // not yet: the job leaves it
    await sys.k.runJob('messenger', 'status-expire', { tenantId: DEV.acme });
    expect((await statusOf(DEV.maria))?.away).toBe(true);
    // its end comes (the clock moved): cleared
    await sys.admin.query(`update mod_messenger.member_status set until = now() - interval '1 second' where account_id = $1`, [DEV.maria]);
    const tick = await sys.k.runJob('messenger', 'status-expire', { tenantId: DEV.acme });
    expect(tick.failed).toEqual([]);
    expect(await statusOf(DEV.maria)).toMatchObject({ away: false, text: '', emoji: '', until: null });
  });

  it('the line reads “Out until …”; an ended one is not shown; the editor’s ends', () => {
    const now = Date.parse('2026-09-29T10:00:00Z');
    expect(statusLine({ text: '', until: '2026-10-03T21:30:00Z', away: true }, now, 'UTC')).toBe('Out until Oct 3, 9:30 PM');
    expect(statusLine({ text: '', until: '2026-10-03T23:59:59Z', away: true }, now, 'UTC')).toBe('Out until Oct 3'); // the day's end
    expect(statusLine({ text: '', until: '2026-10-04T00:00:00Z', away: true }, now, 'UTC')).toBe('Out until Oct 4');
    expect(statusLine({ text: 'Back Monday', until: null, away: true }, now)).toBe('Out of office · Back Monday');
    expect(statusLine({ text: 'Focusing', until: '2026-09-29T12:00:00Z', away: false }, now, 'UTC')).toBe('Focusing · until 12:00 PM');
    expect(untilLabel('2026-09-29T12:00:00Z', now, 'UTC')).toBe('12:00 PM');
    expect(statusesOf([aStatus('2026-09-29T09:00:00Z')], now).size).toBe(0);
    expect(statusesOf([aStatus('2026-09-29T11:00:00Z'), aStatus(null)], now).size).toBe(1);
    const at = new Date(2026, 8, 29, 10, 0); // a Tuesday
    expect(clearAt('never', at)).toBeNull();
    expect(new Date(clearAt('today', at)!).getDate()).toBe(29);
    expect(new Date(clearAt('week', at)!).getDay()).toBe(0);
    expect(new Date(clearAt('date', at, '2026-10-03')!).getDate()).toBe(3);
  });
});
