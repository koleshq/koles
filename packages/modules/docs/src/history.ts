/**
 * The history of a document (ADR 0030 §10). A version is the text as it was *before* a change: what people wrote last is the document
 * itself. One is kept when the last is ten minutes old — so the first change of a day keeps what the day before left — and when a
 * change takes most of the text away, however soon. The job `purge-versions` removes those without a name after a while.
 */
import { and, count, desc, eq, isNotNull, lt, sql } from 'drizzle-orm';
import { ConfigError, defineQuery, KolesError, limitFromEnv, type CommandContext, type QueryContext } from '@koles/core';
import { doc, docVersion } from './schema.ts';
import { inputs, NAMED_MAX, VERSIONS_PAGE, type DocVersion, type DocVersions, type DocVersionText } from './shared.ts';

type DocRow = typeof doc.$inferSelect;
type VersionRow = typeof docVersion.$inferSelect;

/** While people write, a version is kept at least this often. */
const EVERY_MINUTES = 10;
const DAYS = { usual: 30, most: 3650 };

/** KOLES_DOCS_HISTORY_DAYS: how long a version without a name stays. */
export function historyDays(env: Record<string, string | undefined> = process.env): number {
  let days: number;
  try {
    days = limitFromEnv(env, 'KOLES_DOCS_HISTORY_DAYS', DAYS.usual);
  } catch (e) {
    throw new ConfigError((e as Error).message);
  }
  if (days > DAYS.most) throw new ConfigError(`KOLES_DOCS_HISTORY_DAYS is at most ${DAYS.most}, got ${days}`);
  return days;
}

/** Keeps `d.text` before `next` takes its place, if it is time; `always` — whatever the time. The caller holds the document's row. */
export async function keepVersion(ctx: CommandContext, d: DocRow, next: string, always = false): Promise<void> {
  if (!d.text || d.text === next) return;
  const since = sql`now() - make_interval(mins => ${EVERY_MINUTES})`;
  const [last] = await ctx.db
    .select({ same: sql<boolean>`${docVersion.text} = ${d.text}`, fresh: sql<boolean>`${docVersion.keptAt} > ${since}` })
    .from(docVersion)
    .where(eq(docVersion.docId, d.id))
    .orderBy(desc(docVersion.keptAt), desc(docVersion.id))
    .limit(1);
  if (last?.same) return;
  // a document just begun has nothing to go back to yet
  const fresh = last ? last.fresh : Date.now() - new Date(d.createdAt).getTime() < EVERY_MINUTES * 60_000;
  if (always || !fresh || next.length * 2 < d.text.length) await insert(ctx, d);
}

const insert = (ctx: CommandContext, d: DocRow, name: string | null = null) =>
  ctx.db
    .insert(docVersion)
    .values({ tenantId: ctx.tenantId, docId: d.id, text: d.text, isPrivate: d.isPrivate, editedBy: d.editedBy, editedAt: d.editedAt, name, namedBy: name === null ? null : ctx.actorId })
    .returning({ id: docVersion.id });

/** What was written while the document was private is its author's: opening it to the space does not open its past. */
const open = (actorId: string, d: Pick<DocRow, 'createdBy'>) => (d.createdBy === actorId ? undefined : eq(docVersion.isPrivate, false));

export async function versionOf(ctx: Pick<QueryContext, 'db' | 'actorId'>, d: DocRow, id: string): Promise<VersionRow> {
  const [v] = await ctx.db
    .select()
    .from(docVersion)
    .where(and(eq(docVersion.id, id), eq(docVersion.docId, d.id), open(ctx.actorId, d)));
  if (!v) throw new KolesError('not_found', 'this version is not in the history any more');
  return v;
}

/** Names the text of `d`, or a version of it. The caller holds the document's row. */
export async function nameVersion(ctx: CommandContext, d: DocRow, name: string | null, version?: string): Promise<string> {
  const v = version === undefined ? null : await versionOf(ctx, d, version);
  if (name === null) {
    if (!v) throw new KolesError('bad_input', 'say which version loses its name');
    if (v.name === null) return v.id;
    if (v.namedBy !== ctx.actorId && d.createdBy !== ctx.actorId && !ctx.can('doc.manage')) throw new KolesError('forbidden', 'only who named it, the document’s author or an admin may take the name away: the version would go');
  } else if (!v?.name) {
    const [n] = await ctx.db
      .select({ n: count() })
      .from(docVersion)
      .where(and(eq(docVersion.docId, d.id), isNotNull(docVersion.name)));
    if (n!.n >= NAMED_MAX) throw new KolesError('quota_exceeded', `a document has at most ${NAMED_MAX} named versions: take the name of one away first`);
  }
  if (!v) return (await insert(ctx, d, name))[0]!.id;
  await ctx.db
    .update(docVersion)
    .set({ name, namedBy: name === null ? null : ctx.actorId })
    .where(eq(docVersion.id, v.id));
  return v.id;
}

/** The job: everything that is due, in this space. */
export async function purgeVersions(ctx: CommandContext): Promise<number> {
  const gone = await ctx.db.delete(docVersion).where(and(sql`${docVersion.name} is null`, sql`${docVersion.keptAt} < now() - make_interval(days => ${historyDays()})`));
  return gone.rowCount ?? 0;
}

/* ------------------------------------------------------------ reading */

const iso = (s: string) => new Date(s).toISOString();
const shown = (v: Omit<VersionRow, 'text' | 'tenantId' | 'docId' | 'isPrivate'>): DocVersion => ({ id: v.id, name: v.name, namedBy: v.namedBy, editedBy: v.editedBy, editedAt: iso(v.editedAt), keptAt: iso(v.keptAt) });

/** The document, for whoever sees it now: by the audience of the object itself, like every other read. */
async function seen(ctx: QueryContext, id: string): Promise<DocRow> {
  const { rows } = await ctx.db.execute<{ audience: string[] | null }>(sql`select audience from core.entity where id = ${id} and deleted_at is null`);
  const [d] = rows[0] && ctx.canSee(rows[0].audience) ? await ctx.db.select().from(doc).where(eq(doc.id, id)) : [];
  if (!d) throw new KolesError('not_found', 'document not found');
  return d;
}

export const docQueries = {
  'docs.doc.versions': defineQuery({
    input: inputs.versions,
    action: 'doc.edit',
    description: 'History of a document: its text as it was, every ten minutes or so while people wrote, and the versions they named. Without the texts: docs.doc.version',
    handler: async (ctx, i): Promise<DocVersions> => {
      const d = await seen(ctx, i.id);
      const { id, name, namedBy, editedBy, editedAt, keptAt } = docVersion;
      const list = await ctx.db
        .select({ id, name, namedBy, editedBy, editedAt, keptAt })
        .from(docVersion)
        .where(and(eq(docVersion.docId, d.id), open(ctx.actorId, d), i.before ? lt(keptAt, i.before) : undefined))
        .orderBy(desc(keptAt), desc(id))
        .limit(VERSIONS_PAGE + 1);
      return { versions: list.slice(0, VERSIONS_PAGE).map(shown), more: list.length > VERSIONS_PAGE, days: historyDays() };
    },
  }),
  'docs.doc.version': defineQuery({
    input: inputs.version,
    action: 'doc.edit',
    description: 'One version of a document from docs.doc.versions: its text in Markdown, and `current` — the text as it is now',
    handler: async (ctx, i): Promise<DocVersionText> => {
      const d = await seen(ctx, i.id);
      const v = await versionOf(ctx, d, i.version);
      // both under the document's id: the core cuts from there what the reader may not read (ADR 0018 §5)
      return { id: d.id, version: shown(v), text: v.text, current: { id: d.id, text: d.text } };
    },
  }),
};
