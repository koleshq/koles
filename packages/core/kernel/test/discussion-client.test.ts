/**
 * The discussion UI's predictions against the real core (K3, ADR 0018 §2): what the client predicts for
 * `core.message.post / react / edit` has the root, the fields and the values the server's snapshot then brings — so the
 * feed does not jump or flicker when the prediction gives way to the confirmed message — and the feed's page query
 * (`feedQuery(root)`) reads a bound discussion's history under its object.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { changes, DEV, DEV_EMAIL } from '../src/index.ts';
import { SyncStore, type ClientEntity, type Pending } from '../../client/src/store.ts';
import { belongs, feedQuery, rootOf } from '../../client/src/discussion/model.ts';
import { boot, client, profileModules } from './harness.ts';

let sys: Awaited<ReturnType<typeof boot>>;
const A = { tenantId: DEV.acme, actorId: DEV.alex, source: 'api' as const };
const run = (command: string, input: unknown) => sys.k.execute({ ...A, command, input }).then((r) => r.result as Record<string, any>);
const inProfile = (m: string) => !process.env.KOLES_MODULES || process.env.KOLES_MODULES.split(',').includes(m);

beforeAll(async () => {
  sys = await boot('koles_test_discussion_client', await profileModules(), { events: false });
});
afterAll(() => sys?.close());

/** Alex's store talking to the in-process app; `predict` shows a command's prediction, `confirm` runs it and syncs. */
async function alexStore() {
  const c = client(sys.k);
  const jar = await c.signIn(DEV_EMAIL.alex);
  const store = new SyncStore({ accountId: DEV.alex, tenantId: DEV.acme, space: 'acme' });
  store.http = (async (method: string, p: string, body?: unknown) => {
    const r = await c.json(jar, method, p, body, 'acme');
    if (r.status >= 400) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  }) as SyncStore['http'];
  const pull = async () => {
    for (;;) {
      const r = await changes(sys.k, DEV.acme, DEV.alex, store.cursor);
      store.applyChanges(r.cursor, r.changes);
      if (!r.more) return;
    }
  };
  const predict = (command: string, input: unknown): Map<string, ClientEntity> => {
    const p: Pending = { key: randomUUID(), command, input, at: Date.now(), status: 'queued' };
    store.pending.push(p);
    store.registerPredictors({});
    const seen = new Map(store.visible());
    store.pending = store.pending.filter((x) => x !== p);
    store.registerPredictors({});
    return seen;
  };
  const confirm = async (command: string, input: unknown) => {
    const r = await run(command, input);
    await pull();
    return r;
  };
  await store.bootstrap();
  return { store, pull, predict, confirm, close: () => c.close() };
}

describe('predictions of the discussion UI match the server’s snapshots', () => {
  it('post, reply, react, edit in a standalone discussion: same root, same fields, same values', async () => {
    const s = await alexStore();
    try {
      const d = randomUUID();
      await s.confirm('core.discussion.create', { id: d, title: 'Predictions', audience: null });
      const disc = s.store.visible().get(d)!;
      expect(disc.type).toBe('core.discussion');

      const id = randomUUID();
      const post = { id, discussionId: d, body: 'Hello **world**', mentions: [DEV.maria] };
      const predicted = s.predict('core.message.post', post).get(id)!;
      await s.confirm('core.message.post', post);
      const server = s.store.visible().get(id)!;
      expect(predicted.aclRef).toBe(server.aclRef);
      expect(Object.keys(predicted.data).toSorted()).toEqual(Object.keys(server.data).toSorted());
      for (const k of ['discussionId', 'subjectId', 'parentId', 'authorId', 'body', 'mentions', 'reactions', 'editedAt', 'replyCount'] as const) expect(predicted.data[k]).toEqual(server.data[k]);
      expect(predicted.title).toBe(server.title); // (`source` differs here only because the test runs as `api`; the UI sends `ui`)
      // the feed of the discussion reads it
      const q = feedQuery(rootOf({ discussionId: d }, disc, undefined)!);
      await s.store.loadPage(q);
      expect(s.store.pageItems(q).filter((e) => belongs({ discussionId: d }, e)).map((e) => e.id)).toEqual([id]);

      const reply = randomUUID();
      const replyIn = { id: reply, discussionId: d, body: 'a reply', parentId: id };
      const pr = s.predict('core.message.post', replyIn);
      await s.confirm('core.message.post', replyIn);
      expect(pr.get(id)!.data.replyCount).toBe(s.store.visible().get(id)!.data.replyCount);
      expect(pr.get(reply)!.data.parentId).toBe(id);

      const react = { id, emoji: '👍' };
      const rr = s.predict('core.message.react', react).get(id)!;
      await s.confirm('core.message.react', react);
      expect(rr.data.reactions).toEqual(s.store.visible().get(id)!.data.reactions);

      const edit = { id, body: 'Hello again', mentions: [] };
      const ed = s.predict('core.message.edit', edit).get(id)!;
      await s.confirm('core.message.edit', edit);
      const after = s.store.visible().get(id)!;
      expect(ed.data.body).toBe(after.data.body);
      expect(ed.title).toBe(after.title);
      expect(typeof after.data.editedAt).toBe('string');
      expect(ed.data.rev).toBe(after.data.rev);

      expect(s.predict('core.message.delete', { id }).has(id)).toBe(false);
      await s.confirm('core.message.delete', { id });
      expect(s.store.visible().has(id)).toBe(false);
    } finally {
      await s.close();
    }
  });

  it.skipIf(!inProfile('tasks'))('a bound discussion: the first message by subjectId is predicted under the task, and the feed of the task reads it', async () => {
    const s = await alexStore();
    try {
      const task = (await s.confirm('tasks.task.create', { title: 'Discuss me', projectId: null })).id as string;
      const id = randomUUID();
      const post = { id, subjectId: task, body: 'first word' };
      const predicted = s.predict('core.message.post', post).get(id)!;
      const r = await s.confirm('core.message.post', post);
      const server = s.store.visible().get(id)!;
      expect(predicted.aclRef).toBe(server.aclRef);
      expect(server.aclRef).toBe(task);
      expect(predicted.data.subjectId).toBe(task);
      const disc = s.store.visible().get(r.discussionId as string)!;
      const root = rootOf({ subjectId: task }, disc, s.store.visible().get(task));
      expect(root).toBe(task);
      await s.store.loadPage(feedQuery(root!));
      expect(s.store.pageItems(feedQuery(root!)).filter((e) => belongs({ subjectId: task }, e)).map((e) => e.id)).toEqual([id]);
    } finally {
      await s.close();
    }
  });
});

describe('the feed after a reload: the stream’s catch-up of older messages is not “new”', () => {
  it('a store at a saved cursor loads the first page, catches up 7 posts and an edit: 3 rows, no duplicate; a new post goes on top; older pages fill the rest once each', async () => {
    const s = await alexStore();
    const later = await alexStore(); // the same person after a reload: an empty lazy cache at the cursor saved before the posts
    try {
      const d = randomUUID();
      await s.confirm('core.discussion.create', { id: d, title: 'Reload', audience: null });
      await later.pull();
      const saved = later.store.cursor;
      const posted: string[] = [];
      for (let i = 1; i <= 7; i++) {
        const id = randomUUID();
        await run('core.message.post', { id, discussionId: d, body: `m${i}` });
        posted.unshift(id); // newest first
        await new Promise((r) => setTimeout(r, 3)); // distinct milliseconds: the client orders by data.createdAt (ms)
      }
      await run('core.message.edit', { id: posted[6], body: 'm1 edited', mentions: [] }); // an old, unloaded one
      await run('core.message.edit', { id: posted[1], body: 'm6 edited', mentions: [] }); // a loaded one
      const root = rootOf({ discussionId: d }, s.store.visible().get(d), undefined)!;
      const q = feedQuery(root);
      const mine = () => later.store.pageItems(q).filter((e) => belongs({ discussionId: d }, e));
      expect(later.store.cursor).toBe(saved);
      await later.store.loadPage(q, { limit: 3 });
      await later.pull(); // the catch-up: every post and both edits
      expect(mine().map((e) => e.id)).toEqual(posted.slice(0, 3));
      expect(mine()[1]?.data.body).toBe('m6 edited');

      const fresh = randomUUID();
      await run('core.message.post', { id: fresh, discussionId: d, body: 'm8' });
      await later.pull();
      expect(mine().map((e) => e.id)).toEqual([fresh, ...posted.slice(0, 3)]);

      while (later.store.pageState(q)?.next !== null) await later.store.loadPage(q, { limit: 3 });
      const all = mine().map((e) => e.id);
      expect(all).toEqual([fresh, ...posted]);
      expect(new Set(all).size).toBe(8);
      expect(later.store.visible().get(posted[6]!)?.data.body).toBe('m1 edited');
    } finally {
      await s.close();
      await later.close();
    }
  });
});
