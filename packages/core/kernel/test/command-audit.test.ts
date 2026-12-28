/**
 * D65: what `core.audit_log` keeps of a module command's input. By default the whole input (who did what, with
 * what); a command that declares `audit(input)` keeps only what that returns — an anonymous answer leaves no value next to
 * its actor (an anonymous answer). The same as `audit` of a core command; the stored result and the transaction are unchanged.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defineCommand, defineModule, DEV } from '../src/index.ts';
import { boot, profileModules } from './harness.ts';

const migrations = fs.mkdtempSync(path.join(os.tmpdir(), 'koles-ca-'));
fs.writeFileSync(path.join(migrations, '0001_init.up.sql'), 'select 1; -- no tables\n');
fs.writeFileSync(path.join(migrations, '0001_init.down.sql'), 'select 1;\n');

const probe = defineModule({
  name: 'ca',
  version: '0.0.1',
  title: 'Audit probe',
  migrations,
  entities: {},
  permissions: { roles: { owner: ['write'], member: ['write'] } },
  commands: {
    'ca.secret.answer': defineCommand({
      input: z.object({ runId: z.string(), value: z.number(), comment: z.string() }),
      description: 'an answer whose values never sit next to its actor',
      action: 'write',
      audit: (i) => ({ runId: i.runId }),
      handler: async () => ({ ok: true }),
    }),
    'ca.plain.do': defineCommand({
      input: z.object({ value: z.number() }),
      description: 'an ordinary command',
      action: 'write',
      handler: async () => ({ ok: true }),
    }),
  },
});

let sys: Awaited<ReturnType<typeof boot>>;
const W = { tenantId: DEV.acme, actorId: DEV.alex, source: 'api' as const };
const audited = async (command: string) => (await sys.admin.query(`select input, actor_id from core.audit_log where tenant_id = $1 and command = $2 order by at`, [DEV.acme, command])).rows as Array<{ input: unknown; actor_id: string }>;

beforeAll(async () => {
  sys = await boot('koles_test_command_audit', [probe, ...(await profileModules())], { events: false });
  await sys.k.setEnabled(DEV.acme, DEV.alex, 'ca', true);
});
afterAll(async () => {
  await sys?.close();
});

describe('D65: a module command’s audit of its input', () => {
  it('a command with `audit` leaves only what it returns next to the actor — no value, no comment', async () => {
    await sys.k.execute({ ...W, command: 'ca.secret.answer', input: { runId: 'r1', value: 4, comment: 'zebra crossing' } });
    const rows = await audited('ca.secret.answer');
    expect(rows).toEqual([{ input: { runId: 'r1' }, actor_id: DEV.alex }]);
    const all = JSON.stringify((await sys.admin.query(`select input, result from core.audit_log a full join core.command_log c on false where a.tenant_id = $1 or c.tenant_id = $1`, [DEV.acme])).rows);
    expect(all).not.toContain('zebra crossing');
  });

  it('without `audit` the whole input is kept, as before', async () => {
    await sys.k.execute({ ...W, command: 'ca.plain.do', input: { value: 7 } });
    expect((await audited('ca.plain.do'))[0]!.input).toEqual({ value: 7 });
  });
});
