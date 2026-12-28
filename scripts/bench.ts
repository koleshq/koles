/**
 * Command latency benchmark against a running server (default :4010), full HTTP path including auth.
 *   pnpm bench [base-url]
 *   pnpm bench [base-url] --search [--keep]   search p95 on a space with ≥ 10 000 entities (ADR 0016 §2): tops the space
 *                                             up with tasks through the command API, times GET /v1/search, then deletes
 *                                             what it created (unless --keep)
 *   pnpm bench [base-url] --bootstrap [--keep] bootstrap of a space with ≥ 5 000 tasks: tops the space up through the
 *                                             command API, times GET /v1/sync/bootstrap (p50/p95) and reports the size
 *                                             of the answer, then deletes what it created (unless --keep)
 *   pnpm bench --lazy [--keep]               lazy types (ADR 0018 §1), in-process against the local Postgres (`pnpm db start`),
 *                                             no server: a fresh database `koles_bench_lazy` with tasks and a bench module
 *                                             with a lazy type; 5 000 tasks, bootstrap size/time; + 20 000 lazy entities seen
 *                                             through one root, bootstrap again (PASS: not larger), page p50/p95; the
 *                                             database is dropped at the end (unless --keep)
 * Signs in as Alex (seed) the real way: email code from the dev mailbox (server with KOLES_DEV=1 KOLES_SEED=1),
 * then works in the `acme` space with the session cookie.
 * Prints p50/p95/p99 of the server-side command time (kernel `ms`) and of the HTTP round trip, sequential and
 * under 10 concurrent writers in one space (they serialise on the tenant's sync counter — the worst case).
 */
const args = process.argv.slice(2);
const base = args.find((a) => !a.startsWith('--')) ?? 'http://localhost:4010';

const pct = (xs: number[], p: number) => {
  const s = xs.toSorted((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))]!;
};
const fmt = (xs: number[]) => `p50 ${pct(xs, 0.5).toFixed(1)}  p95 ${pct(xs, 0.95).toFixed(1)}  p99 ${pct(xs, 0.99).toFixed(1)} ms  (n=${xs.length})`;

// In-process (no server): the bench module with a lazy type lives next to the kernel's tests, where its dependencies resolve.
if (args.includes('--lazy')) process.exit(await (await import('../packages/core/kernel/test/bench-lazy.ts')).benchLazy({ keep: args.includes('--keep'), fmt }));


async function signIn(email: string) {
  const origin = process.env.KOLES_PUBLIC_URL ?? 'http://localhost:5210';
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const sent = await post('/api/auth/email-otp/send-verification-otp', { email, type: 'sign-in' });
  if (!sent.ok) throw new Error(`send code: ${sent.status} ${await sent.text()}`);
  const box = (await (await fetch(`${base}/v1/dev/mail?to=${encodeURIComponent(email)}`)).json()) as { mail: Array<{ text: string }> };
  const otp = /code is (\d{6})/.exec(box.mail[0]?.text ?? '')?.[1];
  if (!otp) throw new Error('no code in the dev mailbox — is the server running with KOLES_DEV=1?');
  const res = await post('/api/auth/sign-in/email-otp', { email, otp });
  if (!res.ok) throw new Error(`sign in: ${res.status} ${await res.text()}`);
  return res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
}
const auth = { cookie: await signIn('alex@acme.test'), 'x-koles-space': 'acme' };
const boot = (await (await fetch(`${base}/v1/sync/bootstrap`, { headers: auth })).json()) as { entities: Array<{ id: string; type: string }> };
const project = boot.entities.find((e) => e.type === 'tasks.project')!.id;

async function cmd(command: string, input: unknown) {
  const t0 = performance.now();
  const res = await fetch(`${base}/v1/commands/${command}`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ input }),
  });
  const body = (await res.json()) as { ms: number; result: { id: string } };
  if (!res.ok) throw new Error(JSON.stringify(body));
  return { server: body.ms, rtt: performance.now() - t0, id: body.result.id };
}

if (args.includes('--search')) process.exit(await benchSearch());
if (args.includes('--bootstrap')) process.exit(await benchBootstrap());

/** Create `n` tasks with 10 concurrent writers; returns their ids, the i-th task at index i. */
async function topUp(n: number, title: (i: number) => string, projectOf: (i: number) => string | null) {
  const created: string[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: 10 }, async () => {
      for (let i = next++; i < n; i = next++) created[i] = (await cmd('tasks.task.create', { title: title(i), projectId: projectOf(i) })).id;
    }),
  );
  return created;
}
async function dropAll(ids: string[]) {
  let i = 0;
  await Promise.all(
    Array.from({ length: 10 }, async () => {
      for (let j = i++; j < ids.length; j = i++) await cmd('tasks.task.delete', { id: ids[j] });
    }),
  );
}

async function bootstrapOnce() {
  const t = performance.now();
  const res = await fetch(`${base}/v1/sync/bootstrap`, { headers: { ...auth, 'accept-encoding': 'identity' } });
  const text = await res.text();
  if (!res.ok) throw new Error(text);
  const body = JSON.parse(text) as { entities: Array<{ type: string }> };
  return { rtt: performance.now() - t, bytes: Buffer.byteLength(text), tasks: body.entities.filter((e) => e.type === 'tasks.task').length, entities: body.entities.length };
}

/** ≥ 5 000 tasks in the space, then the bootstrap a client downloads on a cold start: time and size. */
async function benchBootstrap(): Promise<number> {
  const TARGET = 5_000;
  const have = boot.entities.filter((e) => e.type === 'tasks.task').length;
  const t0 = performance.now();
  // Spread over 10 projects (+ a seventh without one): appending at the end of one list lengthens the fractional rank
  // of the next task (packages/modules/tasks/src/domain/rank.ts), and a single list of thousands runs out of rank length.
  const projects: string[] = [];
  for (let p = 0; p < 10; p++) projects.push((await cmd('tasks.project.create', { name: `Bench bootstrap ${p}` })).id);
  const created = await topUp(Math.max(0, TARGET - have), (i) => `bench-bootstrap task ${i} with a title of a usual length`, (i) => (i % 7 ? projects[i % 10]! : null));
  if (created.length) console.log(`seeded ${created.length} tasks in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  for (let i = 0; i < 3; i++) await bootstrapOnce(); // warm-up
  const rtt: number[] = [];
  let last = await bootstrapOnce();
  for (let r = 0; r < 20; r++) {
    last = await bootstrapOnce();
    rtt.push(last.rtt);
  }
  if (!args.includes('--keep')) {
    await dropAll(created.filter((_, i) => i % 7 === 0)); // the ones without a project
    for (const p of projects) await cmd('tasks.project.delete', { id: p }); // a project goes to Trash with its tasks
  }
  console.log(`bootstrap of ${last.tasks} tasks (${last.entities} entities)  http`, fmt(rtt));
  console.log(`bootstrap answer: ${(last.bytes / 1024 / 1024).toFixed(2)} MiB uncompressed, ${Math.round(last.bytes / last.entities)} B per entity`);
  return 0;
}

async function searchOnce(q: string) {
  const t = performance.now();
  const res = await fetch(`${base}/v1/search?q=${encodeURIComponent(q)}`, { headers: auth });
  const body = (await res.json()) as { ms: number; results: unknown[] };
  if (!res.ok) throw new Error(JSON.stringify(body));
  return { server: body.ms, rtt: performance.now() - t };
}

/** ≥ 10 000 entities in the space, then mixed queries (prefix, several words, typos, misses) over HTTP. */
async function benchSearch(): Promise<number> {
  const TARGET = 10_000;
  const words = ['alpha', 'bravo', 'client', 'delta', 'echo', 'invoice', 'golf', 'hotel', 'india', 'juliet', 'kilo', 'lima', 'mike', 'november', 'oscar', 'papa', 'quebec', 'romeo', 'sierra', 'tango'];
  const missing = Math.max(0, TARGET - boot.entities.length);
  const created: string[] = [];
  const t0 = performance.now();
  let next = 0;
  await Promise.all(
    Array.from({ length: 10 }, async () => {
      for (let i = next++; i < missing; i = next++) {
        const title = `bench-search ${words[i % 20]} ${words[Math.floor(i / 20) % 20]} ${words[Math.floor(i / 400) % 20]} ${i}`;
        created.push((await cmd('tasks.task.create', { title, projectId: i % 7 ? project : null })).id);
      }
    }),
  );
  if (missing) console.log(`seeded ${missing} tasks in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  const total = boot.entities.length + missing;
  const queries = ['inv', 'client', 'alpha bravo', 'hotel india', 'clinet', 'invoce', 'tango sierra romeo', 'bench', 'nov', 'quebec 42', 'zzz nothing', 'k'];
  for (const q of queries) await searchOnce(q); // warm-up
  const server: number[] = [];
  const rtt: number[] = [];
  for (let r = 0; r < 25; r++) {
    for (const q of queries) {
      const x = await searchOnce(q);
      server.push(x.server);
      rtt.push(x.rtt);
    }
  }
  if (!args.includes('--keep')) {
    let i = 0;
    await Promise.all(Array.from({ length: 10 }, async () => {
      for (let j = i++; j < created.length; j = i++) await cmd('tasks.task.delete', { id: created[j] });
    }));
  }
  console.log(`search over ${total} entities  server`, fmt(server));
  console.log(`search over ${total} entities  http  `, fmt(rtt));
  const ok = pct(server, 0.95) <= 150 && pct(rtt, 0.95) <= 150;
  console.log(ok ? 'PASS: search p95 ≤ 150 ms' : 'FAIL: search p95 > 150 ms');
  return ok ? 0 : 1;
}

// warm-up
for (let i = 0; i < 20; i++) await cmd('tasks.task.create', { title: `bench warm ${i}`, projectId: project });

const seqServer: number[] = [];
const seqRtt: number[] = [];
const ids: string[] = [];
for (let i = 0; i < 300; i++) {
  const kind = i % 3;
  const r =
    kind === 0 || !ids.length
      ? await cmd('tasks.task.create', { title: `bench ${i}`, projectId: project })
      : kind === 1
        ? await cmd('tasks.task.update', { id: ids[i % ids.length], title: `bench ${i} renamed` })
        : await cmd('tasks.task.complete', { id: ids[i % ids.length], done: i % 2 === 0 });
  if (kind === 0) ids.push(r.id);
  seqServer.push(r.server);
  seqRtt.push(r.rtt);
}

const conServer: number[] = [];
const conRtt: number[] = [];
await Promise.all(
  Array.from({ length: 10 }, async (_, w) => {
    for (let i = 0; i < 30; i++) {
      // the status by category: every workflow has todo and done (the simple one of General has no `doing`)
      const r = await cmd('tasks.task.update', { id: ids[(w * 30 + i) % ids.length], category: i % 2 ? 'done' : 'todo' });
      conServer.push(r.server);
      conRtt.push(r.rtt);
    }
  }),
);

// clean up the bench tasks so the dev space stays readable
for (const id of ids) await cmd('tasks.task.delete', { id });
const warm = (await (await fetch(`${base}/v1/sync/bootstrap`, { headers: auth })).json()) as { entities: Array<{ id: string; title: string }> };
for (const e of warm.entities.filter((x) => x.title.startsWith('bench warm'))) await cmd('tasks.task.delete', { id: e.id });

console.log('sequential  server', fmt(seqServer));
console.log('sequential  http  ', fmt(seqRtt));
console.log('10 writers  server', fmt(conServer));
console.log('10 writers  http  ', fmt(conRtt));
const ok = pct(seqServer, 0.95) < 150 && pct(conServer, 0.95) < 150;
console.log(ok ? 'PASS: p95 < 150 ms' : 'FAIL: p95 >= 150 ms');
process.exit(ok ? 0 : 1);
