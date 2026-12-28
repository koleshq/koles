/**
 * Search (ADR 0016 §2): tenant + audience isolation, typos, prefixes, freshness after update/delete, disabled modules,
 * the `types` filter, the HTTP surface, and p95 ≤ 150 ms on a space with 10 000 entities.
 * Runs on the probe module + the profile's modules; the checks of a tasks field skip in a profile without tasks.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEV, DEV_EMAIL, search, SEARCH_LIMIT, toTsQuery } from '../src/index.ts';
import probe from './probe/probe.ts';
import { boot, client, profileModules } from './harness.ts';

let sys: Awaited<ReturnType<typeof boot>>;
let installed: string[];
type Who = { tenantId: string; actorId: string; source: 'api' };
const A: Who = { tenantId: DEV.acme, actorId: DEV.alex, source: 'api' };
const M: Who = { tenantId: DEV.acme, actorId: DEV.maria, source: 'api' };
const B: Who = { tenantId: DEV.globex, actorId: DEV.bob, source: 'api' };

const run = (who: Who, command: string, input: unknown) => sys.k.execute({ ...who, command, input }).then((r) => r.result as { id: string });
const find = (who: Who, q: string, opts: { types?: string[]; limit?: number } = {}) => search(sys.k, who.tenantId, who.actorId, { q, ...opts });
const titles = async (who: Who, q: string, opts?: { types?: string[] }) => (await find(who, q, opts)).map((h) => h.title);
const has = (m: string) => installed.includes(m);
/** Collected before beforeAll runs: the profile (KOLES_MODULES, default = every module) decides. */
const inProfile = (m: string) => !process.env.KOLES_MODULES || process.env.KOLES_MODULES.split(',').includes(m);
/**
 * The p95 timing below is stable in isolation but flaky under file-parallel load (contending for the same CPU/DB as
 * every other vitest file) — scripts/verify.sh runs it as its own serial "perf" stage with KOLES_PERF=1; everywhere
 * else (including this same file in the full and profile runs) it is skipped, not weakened.
 */
const perfEnabled = !!process.env.KOLES_PERF;

let general: string;

beforeAll(async () => {
  const modules = [probe, ...(await profileModules())];
  installed = modules.map((m) => m.name);
  sys = await boot('koles_test_search', modules, { events: false });
  if (has('tasks')) {
    general = (await sys.admin.query(`select id from core.entity where tenant_id = $1 and type = 'tasks.project'`, [DEV.acme])).rows[0].id;
  }
});
afterAll(() => sys?.close());

describe('query parsing', () => {
  it('keeps letters and digits only, requires every word, the last as a prefix', () => {
    expect(toTsQuery('  Send the INV ')).toBe(`'send' & 'the' & 'inv':*`);
    expect(toTsQuery(`it's & | ! :* ()`)).toBe(`'it' & 's':*`);
    expect(toTsQuery('Счёт клиенту')).toBe(`'счёт' & 'клиенту':*`);
    expect(toTsQuery(' -- ')).toBeNull();
  });
});

describe.skipIf(!inProfile('tasks'))('search over the graph (tasks)', () => {
  it('(а) never returns another tenant’s entities, even for the exact title', async () => {
    await run(A, 'tasks.task.create', { title: 'Acme merger plan', projectId: general });
    expect(await titles(A, 'Acme merger plan')).toEqual(['Acme merger plan']);
    expect(await find(B, 'Acme merger plan')).toEqual([]);
    expect(await find(B, 'merger')).toEqual([]);
  });

  it('(б) a private task of Alex is not found by Maria (same space), and is by Alex and its assignee', async () => {
    const { id } = await run(A, 'tasks.task.create', { title: 'Alex salary review', projectId: null });
    expect(await titles(A, 'Alex salary review')).toEqual(['Alex salary review']);
    expect(await find(M, 'Alex salary review')).toEqual([]);
    expect(await find(M, 'salary')).toEqual([]);
    expect(await find(M, 'salray')).toEqual([]); // not through the typo fallback either
    await run(A, 'tasks.task.update', { id, assigneeId: DEV.maria });
    expect(await titles(M, 'salary')).toEqual(['Alex salary review']);
  });

  it('(в) a typo finds the title through trigrams: clinet, cliеnt (Cyrillic е) → client', async () => {
    await run(A, 'tasks.task.create', { title: 'Call the client back', projectId: general });
    expect(await titles(A, 'clinet')).toContain('Call the client back');
    expect(await titles(A, 'cliеnt')).toContain('Call the client back');
    expect(await titles(M, 'clinet')).toContain('Call the client back'); // public: the whole space
  });

  it('(г) a prefix finds the word: inv → invoice; FTS hits come first', async () => {
    const { id } = await run(A, 'tasks.task.create', { title: 'Send the invoice to Initech', projectId: general });
    const hits = await find(A, 'inv');
    expect(hits[0]).toMatchObject({ id, title: 'Send the invoice to Initech', type: 'tasks.task', module: 'tasks' });
    // No text besides the title: the snippet is at most the task's key (indexed so that GEN-5 finds it), never other text.
    const key = ((await sys.admin.query(`select data->>'key' as key from core.entity where id = $1`, [id])).rows[0] as { key: string }).key;
    expect([null, key]).toContain(hits[0]!.snippet);
    expect(hits[0]!.updatedAt).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(await titles(A, 'send inv')).toEqual(['Send the invoice to Initech']);
  });

  it('(д) after a rename the new title is found and the old one is not', async () => {
    const { id } = await run(A, 'tasks.task.create', { title: 'Quarterly report draft', projectId: general });
    expect(await titles(A, 'quarterly')).toEqual(['Quarterly report draft']);
    await run(A, 'tasks.task.update', { id, title: 'Annual summary draft' });
    expect(await find(A, 'quarterly')).toEqual([]);
    expect(await titles(A, 'annual')).toEqual(['Annual summary draft']);
  });

  it('(е) a deleted (trashed) entity is not found', async () => {
    const { id } = await run(A, 'tasks.task.create', { title: 'Obsolete zebra task', projectId: general });
    expect(await titles(A, 'zebra')).toEqual(['Obsolete zebra task']);
    await run(A, 'tasks.task.delete', { id });
    expect(await find(A, 'zebra')).toEqual([]);
    expect(await find(A, 'zebar')).toEqual([]);
  });

  it('(з) `types` narrows the result to the given entity types', async () => {
    await run(A, 'tasks.task.create', { title: 'Walrus migration', projectId: general });
    await run(A, 'probe.item.create', { title: 'Walrus feeding' });
    expect((await titles(A, 'walrus')).toSorted()).toEqual(['Walrus feeding', 'Walrus migration']);
    expect(await titles(A, 'walrus', { types: ['tasks.task'] })).toEqual(['Walrus migration']);
    expect(await titles(A, 'walrus', { types: ['probe.item'] })).toEqual(['Walrus feeding']);
    expect(await titles(A, 'walrus', { types: ['tasks.project'] })).toEqual([]);
  });
});

describe('search over the graph (core)', () => {
  it('(ж) entities of a module disabled in the space are not searched', async () => {
    await run(A, 'probe.item.create', { title: 'Platypus inventory' });
    expect(await titles(A, 'platypus')).toEqual(['Platypus inventory']);
    await sys.k.setEnabled(DEV.acme, DEV.alex, 'probe', false);
    try {
      expect(await find(A, 'platypus')).toEqual([]);
      expect(await find(A, 'platypsu')).toEqual([]);
    } finally {
      await sys.k.setEnabled(DEV.acme, DEV.alex, 'probe', true);
    }
    expect(await titles(A, 'platypus')).toEqual(['Platypus inventory']);
  });

  it('a secret item is visible only to its audience', async () => {
    await run(A, 'probe.item.create', { title: 'Okapi secret plan', secret: true });
    expect(await titles(A, 'okapi')).toEqual(['Okapi secret plan']);
    expect(await find(M, 'okapi')).toEqual([]);
  });

  it('a non-member of the space gets nothing (forbidden), not an empty tenant', async () => {
    await expect(search(sys.k, DEV.globex, DEV.alex, { q: 'anything' })).rejects.toMatchObject({ code: 'forbidden' });
  });

  it.skipIf(!inProfile('tasks'))('searchable fields beyond the title are indexed by the kernel (the description of a task) and come back as a snippet', async () => {
    const { id } = await run(A, 'tasks.task.create', { title: 'Travel', description: 'Remember to pack the kangaroo adapter before the flight to Sydney on Monday.' });
    const [hit] = await find(A, 'kangaroo');
    expect(hit).toMatchObject({ id, title: 'Travel', type: 'tasks.task', module: 'tasks' });
    expect(hit!.snippet).toContain('kangaroo');
    await run(A, 'tasks.task.update', { id, description: 'Nothing about marsupials any more.' });
    expect(await find(A, 'kangaroo')).toEqual([]);
    expect(await titles(A, 'marsupials')).toEqual(['Travel']);
    const row = (await sys.admin.query(`select search_text from core.entity where id = $1`, [id])).rows[0];
    expect(row.search_text).toMatch(/^[A-Z]+-\d+\nNothing about marsupials any more\.$/); // the key and the description; the title is weight A, not repeated in the text
  });
});

describe('GET /v1/search', () => {
  it('answers in the caller’s space only, clamps `limit`, filters `types`', async () => {
    const c = client(sys.k);
    try {
      const alex = await c.signIn(DEV_EMAIL.alex);
      const bob = await c.signIn(DEV_EMAIL.bob);
      for (let i = 0; i < 60; i++) await run(A, 'probe.item.create', { title: `Capybara ${i}` });
      const def = await c.json(alex, 'GET', '/v1/search?q=capybara', undefined, 'acme');
      expect(def.status).toBe(200);
      expect(def.body.results).toHaveLength(SEARCH_LIMIT.default);
      expect(def.body.results[0]).toEqual({ id: expect.any(String), type: 'probe.item', module: 'probe', title: expect.stringMatching(/^Capybara/), snippet: null, updatedAt: expect.any(String) });
      expect((await c.json(alex, 'GET', '/v1/search?q=capybara&limit=500', undefined, 'acme')).body.results).toHaveLength(SEARCH_LIMIT.max);
      expect((await c.json(alex, 'GET', '/v1/search?q=capybara&limit=3', undefined, 'acme')).body.results).toHaveLength(3);
      expect((await c.json(alex, 'GET', '/v1/search?q=capybara&types=tasks.task', undefined, 'acme')).body.results).toHaveLength(0);
      expect((await c.json(alex, 'GET', '/v1/search?q=', undefined, 'acme')).body.results).toEqual([]);
      expect((await c.json(bob, 'GET', '/v1/search?q=capybara', undefined, 'globex')).body.results).toEqual([]);
      expect((await c.json(bob, 'GET', '/v1/search?q=capybara', undefined, 'acme')).status).toBe(403);
      expect((await c.json(null, 'GET', '/v1/search?q=capybara', undefined, 'acme')).status).toBe(401);
    } finally {
      await c.close();
    }
  });
});

describe.skipIf(!perfEnabled)('performance (ADR 0016 §2: p95 ≤ 150 ms on a space with 10 000 entities)', () => {
  it('p95 of search on 10 000 entities stays under 150 ms', async () => {
    // Bulk rows straight into the graph (the command path is measured elsewhere); the generated vector is computed by Postgres.
    await sys.admin.query(
      `with w(words) as (select array['alpha','bravo','client','delta','echo','invoice','golf','hotel','india','juliet','kilo','lima','mike','november','oscar','papa','quebec','romeo','sierra','tango'])
       insert into core.entity (id, tenant_id, type, module, title, state, audience, data, search_text)
       select gen_random_uuid(), $1, 'probe.item', 'probe',
              initcap(words[1 + i % 20]) || ' ' || words[1 + (i / 20) % 20] || ' ' || words[1 + (i / 400) % 20] || ' #' || i,
              'open', case when i % 7 = 0 then array[$2::uuid] end, '{}'::jsonb,
              'Details for item ' || i || ': ' || words[1 + (i * 7) % 20] || ' ' || words[1 + (i * 13) % 20] || ' and the rest of the description text.'
       from generate_series(1, 10000) i, w`,
      [DEV.acme, DEV.alex],
    );
    await sys.admin.query('analyze core.entity');
    const n = Number((await sys.admin.query(`select count(*) from core.entity where tenant_id = $1`, [DEV.acme])).rows[0].count);
    expect(n).toBeGreaterThanOrEqual(10_000);

    const queries = ['inv', 'client', 'alpha bravo', 'hotel india', 'clinet', 'invoce', 'tango sierra romeo', 'details', 'nov', 'quebec 42', 'zzz nothing', 'k'];
    for (const q of queries) await find(M, q); // warm-up
    const ms: number[] = [];
    for (let r = 0; r < 20; r++) {
      for (const q of queries) {
        const t0 = performance.now();
        await find(r % 2 ? A : M, q);
        ms.push(performance.now() - t0);
      }
    }
    const s = ms.toSorted((a, b) => a - b);
    const p = (x: number) => s[Math.min(s.length - 1, Math.floor(x * s.length))]!;
    console.log(`[search] ${n} entities in the space, n=${ms.length}: p50 ${p(0.5).toFixed(1)} ms, p95 ${p(0.95).toFixed(1)} ms, max ${s.at(-1)!.toFixed(1)} ms`);
    expect(p(0.95)).toBeLessThanOrEqual(150);
    expect((await find(A, 'invoice')).length).toBe(SEARCH_LIMIT.default);
  });
});
