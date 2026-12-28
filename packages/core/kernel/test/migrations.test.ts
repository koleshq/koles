/**
 * Migrations are reversible (principle 11, ADR 0016 §5): on a clean database every migration of core and of every
 * module in the profile goes up → down → up, and the schema after the second up is identical to the first —
 * tables, constraints, indexes, RLS, policies and grants included.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import pg from 'pg';
import { CORE_MIGRATIONS, installCore, installModule, rollback, type ModuleManifest } from '../src/index.ts';
import { freshDatabase, profileModules } from './harness.ts';

const ids = (dir: string) => fs.readdirSync(dir).filter((f) => f.endsWith('.up.sql')).toSorted().map((f) => f.replace(/\.up\.sql$/, ''));

/** Everything the migrations and the runner's contract put into the given schemas, as sorted text (ACL entries sorted — grant order is not state). */
async function fingerprint(c: pg.Client, schemas: string[]) {
  const { rows } = await c.query(
    `select x from (
      select format('col %s.%s.%s %s %s %s', table_schema, table_name, column_name, udt_name, is_nullable, column_default) x
        from information_schema.columns where table_schema = any($1)
      union all select format('con %s.%s %s', n.nspname, c.conname, pg_get_constraintdef(c.oid))
        from pg_constraint c join pg_namespace n on n.oid = c.connamespace where n.nspname = any($1)
      union all select format('idx %s', indexdef) from pg_indexes where schemaname = any($1)
      union all select format('pol %s.%s %s %s %s', n.nspname, r.relname, p.polname, pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid))
        from pg_policy p join pg_class r on r.oid = p.polrelid join pg_namespace n on n.oid = r.relnamespace where n.nspname = any($1)
      union all select format('rel %s.%s %s rls=%s force=%s acl=%s', n.nspname, r.relname, r.relkind, r.relrowsecurity, r.relforcerowsecurity, (select string_agg(a::text, ',' order by a::text) from unnest(r.relacl) a))
        from pg_class r join pg_namespace n on n.oid = r.relnamespace where n.nspname = any($1) and r.relkind in ('r', 'S')
      union all select format('nsp %s acl=%s', nspname, (select string_agg(a::text, ',' order by a::text) from unnest(nspacl) a)) from pg_namespace where nspname = any($1)
    ) s order by x`,
    [schemas],
  );
  return rows.map((r) => r.x as string);
}

let modules: ModuleManifest[];
let adminUrl: string;
let admin: pg.Client;
const schemas = () => ['core', ...modules.map((m) => `mod_${m.name}`)];
const tableCount = async (schema: string) => Number((await admin.query(`select count(*) from pg_tables where schemaname = $1`, [schema])).rows[0].count);

beforeAll(async () => {
  modules = await profileModules();
  adminUrl = (await freshDatabase('koles_test_migrations')).adminUrl;
  admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
});
afterAll(() => admin?.end());

it('a Postgres that can not be reached: the error names the address, never the password', async () => {
  const error = await installCore('postgres://koles:hunter2@127.0.0.1:1/koles').catch((e: Error) => e);
  expect(String(error)).toMatch(/cannot connect to Postgres at 127\.0\.0\.1:1: /);
  expect(String(error)).not.toContain('hunter2');
});

describe('migrations up → down → up (principle 11)', () => {
  it('core and every module of the profile reverse cleanly and re-apply to the same schema', async () => {
    expect(await installCore(adminUrl)).toEqual(ids(CORE_MIGRATIONS));
    for (const m of modules) expect(await installModule(adminUrl, m)).toEqual(ids(m.migrations));
    const first = await fingerprint(admin, schemas());
    expect(first.some((x) => x.startsWith('pol core.entity tenant_isolation'))).toBe(true);

    // Modules first (their down drops only their own tables), then core.
    for (const m of modules.toReversed()) {
      const all = ids(m.migrations);
      expect(await rollback(adminUrl, m.name, m.migrations, all.length)).toEqual(all.toReversed());
      expect(await tableCount(`mod_${m.name}`)).toBe(0);
    }
    const core = ids(CORE_MIGRATIONS);
    expect(await rollback(adminUrl, 'core', CORE_MIGRATIONS, core.length)).toEqual(core.toReversed());
    expect((await admin.query(`select to_regnamespace('core') as n`)).rows[0].n).toBeNull();

    expect(await installCore(adminUrl)).toEqual(core);
    for (const m of modules) expect(await installModule(adminUrl, m)).toEqual(ids(m.migrations));
    expect(await fingerprint(admin, schemas())).toEqual(first);
  });

  it('each core migration reverses on its own: the last k come off and go back on to the same schema', async () => {
    const before = await fingerprint(admin, ['core']);
    const core = ids(CORE_MIGRATIONS);
    for (let k = 1; k < core.length; k++) {
      const last = core.slice(-k);
      expect(await rollback(adminUrl, 'core', CORE_MIGRATIONS, k)).toEqual(last.toReversed());
      if (last.includes('0002_core_security')) {
        const bare = (await admin.query(`select count(*) from pg_policy p join pg_class r on r.oid = p.polrelid where r.relnamespace = 'core'::regnamespace`)).rows[0].count;
        expect(Number(bare)).toBe(0); // the security layer came off with it
      }
      expect(await installCore(adminUrl)).toEqual(last);
      expect(await fingerprint(admin, ['core'])).toEqual(before);
    }
  });
});
