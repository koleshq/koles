/**
 * The history of a document (ADR 0030 §10), over a real Postgres: what is kept and when, for how long, who reads it, and that going
 * back loses nothing either. Time passes here by moving what is in the tables into the past.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { DEV, KolesError, openCollab, pushCollab, settleCollab, type Source } from '@koles/core';
import docs from '../src/server.ts';
import { rewrite, toMarkdown } from '../src/format/text.ts';
import { historyDays } from '../src/history.ts';
import { NAMED_MAX, VERSIONS_PAGE, type DocVersions, type DocVersionText } from '../src/shared.ts';
import { boot } from '../../../core/kernel/test/harness.ts';

type Who = { tenantId: string; actorId: string; source: Source };
const A: Who = { tenantId: DEV.acme, actorId: DEV.alex, source: 'ui' };
const M: Who = { tenantId: DEV.acme, actorId: DEV.maria, source: 'ui' };
const B: Who = { tenantId: DEV.globex, actorId: DEV.bob, source: 'ui' };

let sys: Awaited<ReturnType<typeof boot>>;
beforeAll(async () => {
  sys = await boot('koles_test_docs_history', [docs]);
}, 60_000);
afterAll(async () => {
  await sys?.close();
});

// oxlint-disable-next-line typescript/no-explicit-any -- command results are loosely typed on purpose here
const run = async (who: Who, command: string, input: unknown): Promise<any> => (await sys.k.execute({ ...who, command: `docs.doc.${command}`, input })).result;
const ask = <T>(who: Who, query: string, input: unknown) => sys.k.query({ ...who, command: `docs.doc.${query}`, input }) as Promise<T>;
const create = async (who: Who, text = '', more: object = {}) => (await run(who, 'create', { title: 'Plan', text, ...more })).id as string;
const list = async (who: Who, id: string) => (await ask<DocVersions>(who, 'versions', { id })).versions;
const read = (who: Who, id: string, version: string) => ask<DocVersionText>(who, 'version', { id, version });
const texts = async (who: Who, id: string) => Promise.all((await list(who, id)).map(async (v) => (await read(who, id, v.id)).text));
const now = async (id: string) => toMarkdown((await openCollab(sys.k, A, id)).update);
const fails = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof KolesError) return e.code;
    throw e;
  }
  throw new Error('unexpectedly succeeded');
};
/** So many minutes go by for this document and its history. */
const later = async (id: string, minutes: number) => {
  await sys.admin.query(`update mod_docs.doc set created_at = created_at - make_interval(mins => $2), edited_at = edited_at - make_interval(mins => $2) where id = $1`, [id, minutes]);
  await sys.admin.query(`update mod_docs.doc_version set kept_at = kept_at - make_interval(mins => $2), edited_at = edited_at - make_interval(mins => $2) where doc_id = $1`, [id, minutes]);
};
/** A person's editor makes the document say `text`; it does not settle by itself here. */
async function types(who: Who, id: string, text: string) {
  const at = await openCollab(sys.k, who, id);
  await pushCollab(sys.k, who, id, rewrite(at.update, text));
}
const write = async (who: Who, id: string, text: string) => {
  await types(who, id, text);
  await settleCollab(sys.k, who.tenantId, id);
};
const part = (n: number) => `Part ${n}. ${'word '.repeat(40_000)}`.trim();
const purge = async (tenantId: string) => (await sys.k.runJob('docs', 'purge-versions', { tenantId, tick: randomUUID() })).ran[0]!.result as { purged: number };

describe('what is kept', () => {
  it('while people write, the text of ten minutes ago or so; not every stop to think', async () => {
    const id = await create(A);
    for (const t of ['A', 'A pl', 'A plan']) await write(A, id, t);
    expect(await list(A, id), 'a document just begun').toEqual([]);
    await later(id, 11);
    await write(M, id, 'A plan, longer');
    await write(M, id, 'A plan, longer still');
    expect(await texts(A, id)).toEqual(['A plan']);
    expect((await list(M, id))[0]).toMatchObject({ name: null, editedBy: DEV.alex });
    await later(id, 9);
    await write(M, id, 'A plan, longer still, on');
    expect(await texts(A, id)).toHaveLength(1);
    await later(id, 2);
    await write(A, id, 'A plan, longer still, on and on');
    expect(await texts(A, id)).toEqual(['A plan, longer still, on', 'A plan']);
    expect((await list(A, id)).map((v) => v.editedBy)).toEqual([DEV.maria, DEV.alex]);
  });

  it('a change that takes most of the text away keeps it, however soon; through the API too', async () => {
    const id = await create(A, 'Everything we agreed on.\n\nAnd the numbers.');
    await write(M, id, 'x');
    expect(await texts(A, id)).toEqual(['Everything we agreed on.\n\nAnd the numbers.']);
    await write(A, id, 'Everything we agreed on, again.');
    await run(M, 'edit', { id, edits: [{ find: 'Everything we agreed on, again.', replace: 'y' }] });
    expect(await texts(A, id)).toEqual(['Everything we agreed on, again.', 'Everything we agreed on.\n\nAnd the numbers.']);
  });

  it('what was typed and never settled is in it when the text goes back', async () => {
    const id = await create(A, 'One.');
    const { version } = await run(A, 'nameVersion', { id, name: 'First' });
    await types(M, id, 'One. Typed a second ago.');
    await run(A, 'restoreVersion', { id, version });
    expect(await now(id)).toBe('One.');
    const [last, first] = await list(A, id);
    expect(last).toMatchObject({ name: null, editedBy: DEV.maria });
    expect(first).toMatchObject({ name: 'First', namedBy: DEV.alex });
    expect((await read(A, id, last!.id)).text).toBe('One. Typed a second ago.');
    // and forth
    await run(A, 'restoreVersion', { id, version: last!.id });
    expect(await now(id)).toBe('One. Typed a second ago.');
    const before = (await list(A, id)).length;
    await run(A, 'restoreVersion', { id, version: last!.id });
    expect(await list(A, id), 'the same text again is no version').toHaveLength(before);
  });

  it('going back is an edit: what somebody types at that moment stays, and an undo takes it back', async () => {
    const id = await create(A, 'Old one.\n\nTail.');
    const { version } = await run(A, 'nameVersion', { id, name: 'Old' });
    await write(A, id, 'New one.\n\nTail.');
    // Maria has the new text open and types at its end; her edit arrives after the text went back
    const hers = new Y.Doc();
    Y.applyUpdate(hers, (await openCollab(sys.k, M, id)).update);
    const sv = Y.encodeStateVector(hers);
    Y.applyUpdate(hers, rewrite(Y.encodeStateAsUpdate(hers), 'New one.\n\nTail. Hers.'));
    const txId = randomUUID();
    await sys.k.executeBatch({ ...A, txId, steps: [{ command: 'docs.doc.restoreVersion', input: { id, version } }] });
    await pushCollab(sys.k, M, id, Y.encodeStateAsUpdate(hers, sv));
    expect(await now(id)).toBe('Old one.\n\nTail. Hers.');
    expect((await sys.k.undo({ tenantId: DEV.acme, actorId: DEV.alex, txId })).undone).toHaveLength(1);
    expect(await now(id)).toBe('New one.\n\nTail. Hers.');
  });

  it('a long document comes back whole, though no person may send so much at once', async () => {
    const id = await create(A);
    const long = [1, 2, 3, 4].map(part).join('\n\n'); // 800 KB
    for (let n = 1; n <= 4; n++) await types(A, id, [1, 2, 3, 4].slice(0, n).map(part).join('\n\n'));
    await settleCollab(sys.k, DEV.acme, id);
    await write(M, id, 'gone');
    const [v] = await list(A, id);
    await run(A, 'restoreVersion', { id, version: v!.id });
    expect((await now(id)) === long).toBe(true);
  });
});

describe('how long', () => {
  it('a version without a name goes after its days, counted from when it was kept; a named one and another space stay', async () => {
    const id = await create(A, 'A text nobody touched for a year.');
    await later(id, 365 * 24 * 60);
    await write(A, id, 'Now.');
    expect(await texts(A, id), 'it was the text until now').toEqual(['A text nobody touched for a year.']);
    await run(A, 'nameVersion', { id, name: 'Kept' });
    const other = await create(B, 'Theirs, and long enough.');
    await write(B, other, 'x');
    await later(id, 29 * 24 * 60);
    await later(other, 31 * 24 * 60);
    await purge(DEV.acme);
    expect(await texts(A, id)).toEqual(['Now.', 'A text nobody touched for a year.']);
    await later(id, 2 * 24 * 60);
    expect((await purge(DEV.acme)).purged).toBe(1);
    expect((await list(A, id)).map((v) => v.name)).toEqual(['Kept']);
    expect(await texts(B, other), 'the job of one space is not the job of another').toHaveLength(1);
    expect(await purge(DEV.globex)).toEqual({ purged: 1 });
    // without its name it is like the others
    const [kept] = await list(A, id);
    await run(A, 'nameVersion', { id, version: kept!.id, name: null });
    expect((await purge(DEV.acme)).purged).toBe(1);
    expect(await list(A, id)).toEqual([]);
    expect(await now(id)).toBe('Now.');
  });

  it('KOLES_DOCS_HISTORY_DAYS says how many; a wrong one stops the start', () => {
    expect(historyDays({})).toBe(30);
    expect(historyDays({ KOLES_DOCS_HISTORY_DAYS: '90' })).toBe(90);
    for (const bad of ['0', '-1', '1.5', 'forever', '4000']) expect(() => historyDays({ KOLES_DOCS_HISTORY_DAYS: bad })).toThrow(/KOLES_DOCS_HISTORY_DAYS/);
  });

  it('a page at a time, the last first; names have an end', async () => {
    const id = await create(A, 'Text.');
    await sys.admin.query(
      `insert into mod_docs.doc_version (tenant_id, doc_id, text, is_private, edited_by, edited_at, kept_at, name, named_by)
       select $1, $2, 'v' || n, false, $3, now(), now() - make_interval(secs => n), 'n' || n, $3 from generate_series(1, $4) n`,
      [DEV.acme, id, DEV.alex, NAMED_MAX],
    );
    const names: Array<string | null> = [];
    for (let before: string | undefined, more = true; more; ) {
      const page = await ask<DocVersions>(A, 'versions', { id, ...(before && { before }) });
      expect(page.versions.length).toBeLessThanOrEqual(VERSIONS_PAGE);
      names.push(...page.versions.map((v) => v.name));
      ({ more } = page);
      before = page.versions.at(-1)!.keptAt;
    }
    expect(names).toEqual(Array.from({ length: NAMED_MAX }, (_, i) => `n${i + 1}`));
    expect(await fails(run(A, 'nameVersion', { id, name: 'One more' }))).toBe('quota_exceeded');
    const [first] = await list(A, id);
    await run(A, 'nameVersion', { id, version: first!.id, name: 'Renamed' });
    expect((await list(A, id))[0]!.name).toBe('Renamed');
  });
});

describe('who reads it', () => {
  it('whoever may write in the document: not a guest, not another space, not for a document in Trash', async () => {
    const id = await create(A, 'secret');
    const { version } = await run(A, 'nameVersion', { id, name: 'V' });
    const mine = await create(B, 'x');
    for (const q of [() => ask(B, 'versions', { id }), () => read(B, id, version), () => run(B, 'restoreVersion', { id, version }), () => run(B, 'nameVersion', { id, name: 'x' })]) expect(await fails(q())).toBe('not_found');
    expect(await fails(read(B, mine, version)), 'a version of another document').toBe('not_found');
    expect(await fails(run(B, 'restoreVersion', { id: mine, version }))).toBe('not_found');
    await sys.admin.query(`update core.membership set role = 'guest' where account_id = $1 and tenant_id = $2`, [DEV.maria, DEV.acme]);
    try {
      for (const q of [() => ask(M, 'versions', { id }), () => read(M, id, version), () => run(M, 'restoreVersion', { id, version })]) expect(await fails(q())).toBe('forbidden');
    } finally {
      await sys.admin.query(`update core.membership set role = 'member' where account_id = $1 and tenant_id = $2`, [DEV.maria, DEV.acme]);
    }
    expect(await fails(run(A, 'purgeVersions', {}))).toBe('forbidden');
    await run(A, 'delete', { id });
    expect(await fails(ask(A, 'versions', { id }))).toBe('not_found');
    expect(await fails(read(A, id, version))).toBe('not_found');
    await run(A, 'restore', { id });
    expect(await texts(A, id)).toEqual(['secret']);
  });

  it('opening a private document to the space does not open what it said before', async () => {
    const id = await create(A, 'Salaries: Maria 100.', { private: true });
    expect(await fails(ask(M, 'versions', { id }))).toBe('not_found');
    const { version } = await run(A, 'nameVersion', { id, name: 'Draft' });
    await write(A, id, 'Hi.');
    await run(A, 'update', { id, private: false });
    expect(await texts(A, id)).toHaveLength(1);
    expect(await list(M, id)).toEqual([]);
    for (const q of [() => read(M, id, version), () => run(M, 'restoreVersion', { id, version }), () => run(M, 'nameVersion', { id, version, name: null })]) expect(await fails(q())).toBe('not_found');
    await later(id, 11);
    await write(M, id, 'Hi all.');
    expect(await texts(M, id), 'what everyone could read, everyone may go back to').toEqual(['Hi.']);
  });

  it('a name is taken away by who gave it, the author or an admin', async () => {
    const id = await create(M, 'text');
    const { version } = await run(A, 'nameVersion', { id, name: 'By Alex' });
    await run(M, 'nameVersion', { id, version, name: null });
    const ofA = await create(A, 'text');
    const named = (await run(A, 'nameVersion', { id: ofA, name: 'By Alex' })).version as string;
    expect(await fails(run(M, 'nameVersion', { id: ofA, version: named, name: null }))).toBe('forbidden');
  });

  it('a class does not pretend to close a text that everyone writes', async () => {
    expect(await fails(sys.k.execute({ ...A, command: 'core.field.setClass', input: { type: 'docs.doc', field: 'text', class: 'restricted' } }))).toBe('bad_input');
  });
});
