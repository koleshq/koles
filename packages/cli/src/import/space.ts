/**
 * The space an import writes to (ADR 0027). Everything goes through the command bus, as the person who runs the import or as
 * the author of a thing, with `source: 'import'`. Ids are made from the ids of the other product, so the same thing always
 * gets the same id: a second run finds what is here and adds the rest. A dry run takes the same path and writes nothing.
 */
import { createHash, randomUUID } from 'node:crypto';
import { as, BlobError, cleanMime, cleanName, CORE_ROLE, FetchRefused, isSystemEmail, KolesError, MESSAGES_BATCH, PEOPLE_BATCH, plainName, type ImportedMessage, type Kernel } from '@koles/core';
import type { Report } from './report.ts';

export interface Member {
  id: string;
  email: string;
  name: string;
  role: 'owner' | 'admin' | 'member' | 'guest';
}
export interface Person {
  /** Its id there. */
  id: string;
  name: string;
  email: string | null;
  guest?: boolean;
  /** Set — no account is made for them: why. A member of the space with this address is still matched. */
  closed?: string;
}
export type Message = ImportedMessage & { /** For the report. */ ref: string };

/** The address the server takes (zod's), so that one odd address does not stop the rest. */
const EMAIL = /^(?!\.)(?!.*\.\.)[A-Za-z0-9_'+\-.]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/;

export function chunks<T>(xs: readonly T[], n: number): T[][] {
  return Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, (i + 1) * n));
}

/** A text longer than one message, in pieces; it is cut at a line or a space where there is one near. */
export function pieces(text: string, max = 10_000): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max / 2) cut = rest.lastIndexOf(' ', max);
    if (cut < max / 2) cut = max;
    // not through the middle of a character written as two
    if (/[\uD800-\uDBFF]/.test(rest[cut - 1]!)) cut--;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\s/, '');
  }
  return [...out, rest];
}

export class Space {
  readonly k: Kernel;
  readonly tenantId: string;
  readonly actorId: string;
  readonly source: string;
  readonly report: Report;
  readonly dry: boolean;
  readonly makeAccounts: boolean;
  /** What stands here for a thing of the other product. */
  readonly map = new Map<string, string>();
  readonly members = new Map<string, Member>();

  constructor(o: { k: Kernel; tenantId: string; actorId: string; source: string; report: Report; makeAccounts: boolean }) {
    this.k = o.k;
    this.tenantId = o.tenantId;
    this.actorId = o.actorId;
    this.source = o.source;
    this.report = o.report;
    this.dry = o.report.dryRun;
    this.makeAccounts = o.makeAccounts;
  }

  /** The id here of a thing there: the same in every run. */
  id(what: string): string {
    const h = createHash('sha1').update(`koles:import:${this.tenantId}:${this.source}:${what}`).digest('hex');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16)}${h.slice(18, 20)}-${h.slice(20, 32)}`;
  }

  async rows<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    return this.k.db.tx(this.tenantId, this.actorId, async (tx) => {
      await as(tx, CORE_ROLE);
      return (await tx.query(sql, params)).rows as T[];
    });
  }

  async load() {
    for (const r of await this.rows<{ x: string; id: string }>(`select external_id as x, entity_id as id from core.import_map where source = $1`, [this.source])) this.map.set(r.x, r.id);
    await this.#members();
  }
  async #members() {
    this.members.clear();
    for (const m of await this.rows<Member>(`select a.id, a.email, a.name, m.role from core.membership m join core.account a on a.id = m.account_id order by a.id`)) this.members.set(m.id, m);
  }

  async run<T>(command: string, input: unknown, o: { key?: string; as?: string } = {}): Promise<T> {
    return (await this.k.execute({ tenantId: this.tenantId, actorId: o.as ?? this.actorId, source: 'import', command, input, ...(o.key && { key: `import:${this.source}:${o.key}` }) })).result as T;
  }

  async remember(what: string, entityId: string) {
    this.map.set(what, entityId);
    if (!this.dry) await this.run('core.import.map', { source: this.source, items: [{ externalId: what, entityId }] });
  }

  /** Which of these are here, deleted ones included: what a person deleted here does not come back. */
  async present(ids: readonly string[]): Promise<Set<string>> {
    const out = new Set<string>();
    for (const part of chunks(ids, 5000)) for (const r of await this.rows<{ id: string }>(`select id from core.entity where id = any($1::uuid[])`, [part])) out.add(r.id);
    return out;
  }
  async entity(id: string): Promise<{ data: Record<string, unknown>; deleted: boolean } | undefined> {
    return (await this.rows<{ data: Record<string, unknown>; deleted: boolean }>(`select data, deleted_at is not null as deleted from core.entity where id = $1`, [id]))[0];
  }

  /** People, matched by address; an account is made where there is none. Answers the account of each id there. */
  async people(list: readonly Person[]): Promise<Map<string, string>> {
    const { report } = this;
    const out = new Map<string, string>();
    const byEmail = new Map([...this.members.values()].map((m) => [m.email.toLowerCase(), m]));
    const go: Array<Person & { email: string }> = [];
    for (const p of list) {
      const known = this.map.get(`person:${p.id}`);
      if (known && this.members.has(known)) {
        out.set(p.id, known);
        report.done('people', 'already');
        continue;
      }
      if (known) {
        report.lost('people', p.id, 'was imported and has left the space since: an import does not bring them back');
        continue;
      }
      const email = p.email?.trim().toLowerCase() ?? '';
      const here = byEmail.get(email);
      if (!here && p.closed) report.lost('people', p.id, p.closed);
      else if (!email) report.lost('people', p.id, 'no email address in the export: their name stays on what they wrote');
      else if (email.length > 320 || !EMAIL.test(email) || isSystemEmail(email)) report.lost('people', p.id, 'their email address cannot be used: their name stays on what they wrote');
      else if (!here && !this.makeAccounts) report.lost('people', p.id, 'nobody with this email address is in the space (--people match)');
      else go.push({ ...p, email });
    }
    const placed = new Map<string, string>();
    if (this.dry) for (const p of go) placed.set(p.id, byEmail.get(p.email)?.id ?? this.id(`account:${p.email}`));
    else
      for (const part of chunks(go, PEOPLE_BATCH)) {
        const r = await this.run<{ people: Array<{ externalId: string; accountId: string }> }>('core.import.people', {
          source: this.source,
          people: part.map((p) => ({ externalId: `person:${p.id}`, email: p.email, name: p.name.slice(0, 400), role: p.guest ? 'guest' : 'member' })),
        });
        for (const x of r.people) placed.set(x.externalId.slice('person:'.length), x.accountId);
      }
    for (const p of go) {
      const accountId = placed.get(p.id)!;
      out.set(p.id, accountId);
      this.map.set(`person:${p.id}`, accountId);
      report.done('people', 'imported');
      if (this.dry && !this.members.has(accountId)) this.members.set(accountId, { id: accountId, email: p.email, name: plainName(p.name) || p.email, role: p.guest ? 'guest' : 'member' });
    }
    if (!this.dry && go.length) await this.#members();
    return out;
  }

  /**
   * Why nothing new may go into a conversation or a project that an earlier import made; null — it may. What is private there
   * must not be read here by anyone who does not read it there: the thing here may be public, or have people who have left it.
   * It is for a person to put right: the import takes nobody out and makes nothing private by itself.
   */
  static closed(there: { isPrivate: boolean; people: readonly string[] }, here: { isPrivate: boolean; memberIds: readonly string[] }): string | null {
    if (!there.isPrivate) return null;
    if (!here.isPrivate) return 'it is private there now, and here everyone in the space reads it: nothing new is added to it';
    const more = here.memberIds.filter((m) => !there.people.includes(m)).length;
    return more ? `it is private, and ${more} of the people who read it here are not in it there: nothing new is added until they are taken out of it here` : null;
  }

  /** Writes the messages that are not here yet (not when it is `closed`); answers those. A root comes before its replies. */
  async messages(to: { discussionId: string } | { subjectId: string }, list: readonly Message[], closed: string | null = null): Promise<Set<string>> {
    const here = await this.present(list.map((m) => m.id));
    const fresh = list.filter((m) => !here.has(m.id));
    if (!this.dry && !closed) for (const part of chunks(fresh, MESSAGES_BATCH)) await this.run('core.import.messages', { source: this.source, ...to, messages: part.map(({ ref: _ref, ...m }) => m) });
    return new Set(fresh.map((m) => m.id));
  }

  /**
   * One file. A reason it cannot come is a loss and not a stop: the next run tries it again. `open` is called only when the
   * file is not here. In a dry run a file that would be fetched counts as one that comes.
   */
  async file(f: { ref: string; parentId: string; ownerId: string | null; name: string; mime?: string; size?: number; createdAt: string; closed?: string | null; open: () => Promise<{ body: AsyncIterable<Uint8Array>; mime?: string }> }): Promise<void> {
    const { report, k } = this;
    const what = `file:${f.ref}`;
    if (this.map.has(what)) return report.done('files', 'already');
    if (f.closed) return report.lost('files', f.ref, f.closed);
    const max = k.fileLimits.maxBytes;
    if (f.size !== undefined && f.size > max) return report.lost('files', f.ref, `larger than this server takes (${Math.floor(max / 1024 / 1024)} MB)`);
    if (this.dry) return report.done('files', 'imported');
    const id = this.id(what);
    const tempKey = `tmp/${randomUUID()}`;
    try {
      const { body, mime } = await f.open();
      const type = cleanMime(f.mime || mime);
      const put = await k.blobs!.put(tempKey, body, { contentType: type, maxBytes: max });
      await this.run('core.import.file', { source: this.source, externalId: what, id, parentId: f.parentId, ownerId: f.ownerId, name: cleanName(f.name || 'file'), mime: type, size: put.size, sha256: put.sha256, tempKey, createdAt: f.createdAt });
      this.map.set(what, id);
      report.done('files', 'imported');
    } catch (e) {
      await k.blobs?.delete(tempKey).catch(() => {});
      if (e instanceof BlobError && e.code === 'file_too_large') return report.lost('files', f.ref, `larger than this server takes (${Math.floor(max / 1024 / 1024)} MB)`);
      // of our own errors the words are known; of the network's only that it failed: an address may hold a token
      report.lost('files', f.ref, e instanceof FetchRefused || e instanceof KolesError ? e.message : `it could not be fetched (${(e as NodeJS.ErrnoException).code ?? (e as Error).name})`);
    }
  }
}
