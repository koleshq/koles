/** A public demo refuses an id that does not begin as its workspace's do (ADR 0029), so the app makes ids in one way: `newId()` of @koles/client. */
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

it('the ids of new objects are made by newId() everywhere in the app: what is random otherwise is a key of a request or a row on the screen', () => {
  const root = path.resolve(import.meta.dirname, '../..');
  const dirs = ['apps/web/src', 'packages/core/client/src', ...fs.readdirSync(path.join(root, 'packages/modules')).map((m) => `packages/modules/${m}/src/client`)];
  const found: string[] = [];
  for (const dir of dirs.filter((d) => fs.existsSync(path.join(root, d))))
    for (const f of fs.readdirSync(path.join(root, dir), { recursive: true, encoding: 'utf8' }))
      if (/\.tsx?$/.test(f)) for (const line of fs.readFileSync(path.join(root, dir, f), 'utf8').split('\n')) if (line.includes('randomUUID')) found.push(`${f}: ${line.trim()}`);
  const known = [/^ids\.ts: /, /: const key = crypto\.randomUUID\(\);$/, /'idempotency-key', crypto\.randomUUID\(\)/, /^text-edit\.tsx: const \[me\] = useState/];
  expect(found.filter((l) => !known.some((k) => k.test(l)))).toEqual([]);
});
