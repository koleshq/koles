/**
 * ADR 0021 (Q6 of the plan): the audit of reads of restricted fields — who read which fields of an object, when,
 * through what — over the test module `dossier` (test/probe/dossier.ts: a card about Sam, `salary` restricted, the group
 * `dossier.staff` holds `pay`, the type's `readAudit`). Hana is in the group; Mia is Sam's manager (in the restricted audience);
 * Oli an ordinary member; Ada an admin; Alex the owner; Gia a guest; Bob owns another space.
 *
 *   access      owners, admins and the holders of the type's `readAudit` action read it; the subject, a manager, a member and
 *               a guest get `forbidden` — though the subject and the manager read the field itself
 *   rows        who / which fields / when / channel, never a value; newest first; paged by `before`; filtered by field; the
 *               objects seen through the object (`acl_ref`) with it
 *   not audited reading the audit writes no `core.field.read` row (it carries no value)
 *   isolation   another space gets none of these rows and cannot name the object
 *   HTTP        GET /v1/entities/:id/reads and GET /v1/reads
 *   manifest    a `readAudit` that is not an action of the module stops the server
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEV, DEV_EMAIL, fieldReads, Kernel, KolesError, readRestricted, type ModuleManifest } from '../src/index.ts';
import { boot, client, profileModules } from './harness.ts';
import dossier, { STAFF_GROUP } from './probe/dossier.ts';

let sys: Awaited<ReturnType<typeof boot>>;
const HANA = '0199a000-0000-7000-8000-00000000f2a1'; // staff (member, in dossier.staff)
const SAM = '0199a000-0000-7000-8000-00000000f2a2'; // the card is about Sam
const MIA = '0199a000-0000-7000-8000-00000000f2a3'; // Sam's manager: in the restricted audience
const OLI = '0199a000-0000-7000-8000-00000000f2a4'; // a member
const ADA = '0199a000-0000-7000-8000-00000000f2a5'; // an admin
const GIA = '0199a000-0000-7000-8000-00000000f2a6'; // a guest
const A = { tenantId: DEV.acme, actorId: DEV.alex, source: 'api' as const };

// oxlint-disable-next-line typescript/no-explicit-any -- command results are loosely typed on purpose here
const run = (command: string, input: unknown) => sys.k.execute({ ...A, command, input }).then((r) => r.result as any);
const fails = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof KolesError) return e.code;
    throw e;
  }
  return 'ok';
};
const auditRows = async () => Number((await sys.admin.query(`select count(*) from core.audit_log where command = 'core.field.read'`)).rows[0].count);
const read = (actorId: string, id: string, channel: 'ui' | 'api' = 'ui') => readRestricted(sys.k, { tenantId: DEV.acme, actorId, id, fields: ['salary'], channel, sid: `s-${actorId}` });
const of = (actorId: string, entityId?: string, more: { field?: string; before?: string; limit?: number } = {}) => fieldReads(sys.k, { tenantId: DEV.acme, actorId, entityId, ...more });

let cardId: string;
let otherId: string;

beforeAll(async () => {
  sys = await boot('koles_test_field_reads', [dossier, ...(await profileModules())], { events: false });
  const people = [
    [HANA, 'hana2@acme.test', 'Hana', 'member'],
    [SAM, 'sam2@acme.test', 'Sam', 'member'],
    [MIA, 'mia2@acme.test', 'Mia', 'member'],
    [OLI, 'oli2@acme.test', 'Oli', 'member'],
    [ADA, 'ada2@acme.test', 'Ada', 'admin'],
    [GIA, 'gia2@outside.test', 'Gia', 'guest'],
  ] as const;
  for (const [id, email, name, role] of people) {
    await sys.admin.query(`insert into core.account (id, email, name, email_verified) values ($1, $2, $3, true) on conflict do nothing`, [id, email, name]);
    await sys.admin.query(`insert into core.membership (tenant_id, account_id, role) values ($1, $2, $3) on conflict do nothing`, [DEV.acme, id, role]);
  }
  await run('core.group.add', { group: STAFF_GROUP, accountId: HANA });
  cardId = (await run('dossier.card.create', { subjectId: SAM, nickname: 'Sammy', salary: 4200, managers: [MIA] })).id;
  otherId = (await run('dossier.card.create', { subjectId: OLI, nickname: 'Oli', salary: 3900 })).id;
  // Sam reads his own pay, his manager reads it, staff reads it twice through two channels; Hana also reads Oli's
  await read(SAM, cardId);
  await read(MIA, cardId, 'api');
  await read(HANA, cardId);
  await read(HANA, otherId);
});
afterAll(async () => {
  await sys?.close();
});

describe('who reads the audit (ADR 0021, Q6)', () => {
  it('the group holding the type’s readAudit, the owner and an admin: every read of the object, newest first', async () => {
    for (const w of [HANA, DEV.alex, ADA]) {
      const r = await of(w, cardId);
      expect(r.rows.map((x) => x.actorId)).toEqual([HANA, MIA, SAM]);
      expect(r.rows.map((x) => x.channel)).toEqual(['ui', 'api', 'ui']);
      expect(r.rows.every((x) => x.entityId === cardId && x.type === 'dossier.card' && x.fields.join() === 'salary' && !Number.isNaN(Date.parse(x.at)))).toBe(true);
      expect(r.next).toBeNull();
    }
  });

  it('the subject, their manager, a member and a guest: forbidden — the subject and the manager read the field, not who else did', async () => {
    for (const w of [SAM, MIA, OLI, GIA]) expect(await fails(of(w, cardId))).toBe('forbidden');
    for (const w of [SAM, MIA, OLI, GIA]) expect(await fails(of(w))).toBe('forbidden');
    expect(await fails(read(SAM, cardId))).toBe('ok');
  });

  it('a row carries no value; the whole space for its auditors; filters by field; pages by `before`', async () => {
    const all = await of(HANA);
    expect(all.rows.map((x) => x.entityId)).toEqual([otherId, cardId, cardId, cardId]);
    expect(JSON.stringify(all)).not.toMatch(/4200|3900/);
    expect((await of(HANA, cardId, { field: 'salary' })).rows).toHaveLength(3);
    expect((await of(HANA, cardId, { field: 'phone' })).rows).toHaveLength(0);
    const p1 = await of(HANA, cardId, { limit: 2 });
    expect(p1.rows.map((x) => x.actorId)).toEqual([HANA, MIA]);
    const p2 = await of(HANA, cardId, { limit: 2, before: p1.next! });
    expect(p2.rows.map((x) => x.actorId)).toEqual([SAM]);
    expect(p2.next).toBeNull();
    expect(await fails(of(HANA, cardId, { before: 'x' }))).toBe('bad_input');
  });

  it('reading the audit is not itself audited: no core.field.read row', async () => {
    const before = await auditRows();
    await of(HANA, cardId);
    await of(DEV.alex);
    expect(await auditRows()).toBe(before);
  });

  it('another space: none of these rows, and the object cannot be named from there', async () => {
    expect((await fieldReads(sys.k, { tenantId: DEV.globex, actorId: DEV.bob })).rows).toEqual([]);
    expect(await fails(fieldReads(sys.k, { tenantId: DEV.globex, actorId: DEV.bob, entityId: cardId }))).toBe('not_found');
    expect(await fails(fieldReads(sys.k, { tenantId: DEV.acme, actorId: DEV.bob, entityId: cardId }))).toBe('forbidden'); // not a member
  });

  it('HTTP: GET /v1/entities/:id/reads and GET /v1/reads', async () => {
    const c = client(sys.k);
    const alex = await c.signIn(DEV_EMAIL.alex);
    const one = await c.json(alex, 'GET', `/v1/entities/${cardId}/reads?limit=1`, undefined, 'acme');
    expect(one.status).toBe(200);
    expect((one.body as { rows: Array<{ actorId: string }>; next: string | null }).rows.map((r) => r.actorId)).toEqual([HANA]);
    expect((one.body as { next: string | null }).next).not.toBeNull();
    const space = await c.json(alex, 'GET', `/v1/reads?types=dossier.card&field=salary`, undefined, 'acme');
    expect((space.body as { rows: unknown[] }).rows).toHaveLength(4);
    const maria = await c.signIn(DEV_EMAIL.maria);
    expect((await c.json(maria, 'GET', `/v1/entities/${cardId}/reads`, undefined, 'acme')).status).toBe(403);
    expect((await c.json(maria, 'GET', `/v1/entities/${randomUUID()}/reads`, undefined, 'acme')).status).toBe(404);
  });

  it('a readAudit that is not an action of the module stops the server', () => {
    const bad: ModuleManifest = { ...dossier, entities: { ...dossier.entities, card: { ...dossier.entities.card, readAudit: 'fly' } } };
    expect(() => new Kernel({ db: sys.db, modules: [bad], internalSecret: 'x' })).toThrow(/readAudit fly is not an action/);
  });
});
