/**
 * Contract test (criterion 4, ADR 0007): the same cross-module scenario must behave identically when a second module
 * (the fixture `journal`) lives in the same process as `tasks` and when it is hosted by another process reached over the network.
 * A difference means a module boundary leaked.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { bootstrap, createHttp, DEV, page, search, type Kernel, type ManifestJson } from '@koles/core';
import tasks from '@koles/mod-tasks/server';
import { boot, until } from '../../packages/core/kernel/test/harness.ts';
import journal, { PAGE } from './journal/journal.ts';

const alex = { tenantId: DEV.acme, actorId: DEV.alex, source: 'api' as const };

interface System {
  /** where commands enter (the process hosting tasks) */
  entry: Kernel;
  /** the process hosting journal (same kernel in-process) */
  journalHost: Kernel;
  close(): Promise<void>;
}

async function logLines(k: Kernel, who = DEV.maria) {
  const snap = await bootstrap(k, DEV.acme, who);
  const j = snap.entities.find((e) => e.type === PAGE && (e.data as { kind: string }).kind === 'log');
  return ((j?.data as { body?: string } | undefined)?.body ?? '').split('\n').filter(Boolean);
}

/** The scenario. Returns a transport-independent summary. */
async function scenario(sys: System) {
  const k = sys.entry;
  const project = (await bootstrap(k, DEV.acme, DEV.alex)).entities.find((e) => e.type === 'tasks.project')!;
  const tag = randomUUID().slice(0, 6);

  const pub = (await k.execute({ ...alex, command: 'tasks.task.create', input: { title: `ship ${tag}`, projectId: project.id } })).result as { id: string };
  await k.execute({ ...alex, command: 'tasks.task.complete', input: { id: pub.id, done: true } });
  const withPublic = await until(async () => {
    const lines = await logLines(k);
    return lines.some((l) => l.endsWith(`✓ ship ${tag}`)) && lines;
  });

  const priv = (await k.execute({ ...alex, command: 'tasks.task.create', input: { title: `secret ${tag}` } })).result as { id: string };
  await k.execute({ ...alex, command: 'tasks.task.complete', input: { id: priv.id, done: true } });
  await new Promise((r) => setTimeout(r, 1500)); // give a wrong delivery every chance to happen
  const afterPrivate = await logLines(k);

  // at-least-once: redeliver the completion event twice to the journal host → still one line
  const [ev] = (
    await k.db.systemTx(async (tx) => (await tx.query(`select * from core.outbox where name = 'tasks.task.completed' and payload->>'taskId' = $1`, [pub.id])).rows)
  ) as Array<{ id: string; name: string; tenant_id: string; actor_id: string; payload: unknown; at: Date }>;
  const event = { id: ev!.id, name: ev!.name, tenantId: ev!.tenant_id, actorId: ev!.actor_id, payload: ev!.payload, at: ev!.at.toISOString() };
  await sys.journalHost.consume('journal', event);
  await sys.journalHost.consume('journal', event);
  const afterRedelivery = await logLines(k);

  // a journal command entering at the tasks process: forwarded when remote, local otherwise
  const created = (await k.execute({ ...alex, command: 'journal.page.create', input: { title: `page ${tag}` } })).result as { id: string };
  const badInput = await k.execute({ ...alex, command: 'journal.page.create', input: { title: '' } }).catch((e) => e.code);
  const count = await k.query({ tenantId: DEV.acme, actorId: DEV.maria, command: 'journal.page.list', input: {} });

  // A message about that page (ADR 0018 §2): the discussion is the core's, bound to an object of a module that may live in
  // another process — posted at the entry process, seen, searched and announced the same way either way.
  const posted = (await k.execute({ ...alex, command: 'core.message.post', input: { subjectId: created.id, body: `about ${tag} page`, mentions: [DEV.maria, DEV.bob] } })).result as {
    id: string;
    discussionId: string;
    mentions: string[];
  };
  const feed = await page(k, DEV.acme, DEV.maria, { type: 'core.message', aclRef: posted.discussionId });
  const found = await search(k, DEV.acme, DEV.maria, { q: `about ${tag}`, types: ['core.message'] });
  const [announced] = (await k.db.systemTx(async (tx) => (await tx.query(`select payload from core.outbox where name = 'core.message.posted' and payload->>'messageId' = $1`, [posted.id])).rows)) as Array<{
    payload: Record<string, unknown>;
  }>;

  return {
    publicJournaled: withPublic.filter((l) => l.endsWith(`✓ ship ${tag}`)).length,
    privateJournaled: afterPrivate.some((l) => l.includes(`secret ${tag}`)),
    linesAfterRedelivery: afterRedelivery.filter((l) => l.endsWith(`✓ ship ${tag}`)).length,
    pageVisible: (await bootstrap(k, DEV.acme, DEV.maria)).entities.some((e) => e.id === created.id),
    badInput,
    listHasPage: (count as Array<{ id: string }>).some((n) => n.id === created.id),
    messageMentions: posted.mentions.length === 1 && posted.mentions[0] === DEV.maria,
    messageInFeed: feed.entities.map((e) => e.id).includes(posted.id),
    messageFound: found.some((h) => h.id === posted.id),
    messageEvent: announced ? Object.keys(announced.payload).toSorted().join(',') : null,
  };
}

const systems: System[] = [];
afterAll(async () => {
  for (const s of systems) await s.close();
});

describe('same scenario, two transports', () => {
  let inProcess: Awaited<ReturnType<typeof scenario>>;

  it('in-process: tasks and journal in one kernel', async () => {
    const one = await boot('koles_test_contract_local', [tasks, journal]);
    systems.push({ entry: one.k, journalHost: one.k, close: () => one.close() });
    inProcess = await scenario(systems.at(-1)!);
    expect(inProcess).toEqual({
      publicJournaled: 1,
      privateJournaled: false,
      linesAfterRedelivery: 1,
      pageVisible: true,
      badInput: 'bad_input',
      listHasPage: true,
      messageMentions: true,
      messageInFeed: true,
      messageFound: true,
      messageEvent: 'authorId,createdAt,discussionId,mentions,messageId,ownerModule,parentId,subjectId', // ids and times, never text (M1 added ownerModule, createdAt)
    });
  });

  it('network: journal hosted by another process, reached over HTTP + the shared queue — identical outcome', async () => {
    const host = await boot('koles_test_contract_net', [journal], { seed: false });
    const hostHttp = createHttp(host.k, null);
    const server = hostHttp.listen(4031);
    const manifest = ((await (await fetch('http://localhost:4031/internal/manifest', { headers: { 'x-koles-internal': 'test-secret' } })).json()) as ManifestJson[])[0]!;
    const entry = await boot('koles_test_contract_net', [tasks], { fresh: false, remotes: [{ url: 'http://localhost:4031', manifest }] });
    systems.push({
      entry: entry.k,
      journalHost: host.k,
      close: async () => {
        await entry.close();
        server.close();
        await host.close();
      },
    });
    expect(entry.k.localModules.map((m) => m.name)).toEqual(['tasks']);
    expect(host.k.localModules.map((m) => m.name)).toEqual(['journal']);
    const overNetwork = await scenario(systems.at(-1)!);
    expect(overNetwork).toEqual(inProcess);
  });
});
