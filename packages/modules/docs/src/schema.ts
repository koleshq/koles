/**
 * docs — Drizzle schema, the single source of the module's DDL (ADR 0016 §5): `pnpm migrations gen docs <name>` turns a change
 * here into the next up-migration; tenant isolation and grants are applied by the core's runner (ADR 0008).
 *
 * What people write is the core's (`core.collab_doc`, ADR 0030). `text` is what it said when it last settled, in Markdown.
 */
import { sql } from 'drizzle-orm';
import { boolean, index, pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core';

const s = pgSchema('mod_docs');
const at = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' });

export const doc = s.table('doc', {
  id: uuid().primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  title: text().notNull(),
  text: text().notNull().default(''),
  isPrivate: boolean('is_private').notNull().default(false),
  createdBy: uuid('created_by').notNull(),
  createdAt: at('created_at').notNull().defaultNow(),
  /** Who changed the text last, and when. Of the text alone: a new title must not stand in the way of a change of the text. */
  editedBy: uuid('edited_by').notNull(),
  editedAt: at('edited_at').notNull().defaultNow(),
  /** In Trash: the row and its text stay. */
  deletedAt: at('deleted_at'),
});

/**
 * The text of a document as it was (ADR 0030 §10): kept before a change, one in a while, and when a person names it. Markdown, like
 * `doc.text`: a document holds only what Markdown says, so nothing is lost, and going back is an edit like any other.
 */
export const docVersion = s.table(
  'doc_version',
  {
    id: uuid().primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull(),
    docId: uuid('doc_id').notNull().references(() => doc.id, { onDelete: 'cascade' }),
    text: text().notNull(),
    /** The document was its author's alone then: this text stays so after it is opened to the space. */
    isPrivate: boolean('is_private').notNull(),
    /** Whose change made this text, and when. */
    editedBy: uuid('edited_by').notNull(),
    editedAt: at('edited_at').notNull(),
    /** Its days are counted from here, not from `editedAt`: until then this was the text of the document. */
    keptAt: timestamp('kept_at', { withTimezone: true, mode: 'string', precision: 3 }).notNull().defaultNow(),
    /** A named one is never removed by the job. */
    name: text(),
    namedBy: uuid('named_by'),
  },
  (t) => [index('doc_version_of').on(t.docId, t.keptAt), index('doc_version_expiring').on(t.tenantId, t.keptAt).where(sql`name is null`)],
);
