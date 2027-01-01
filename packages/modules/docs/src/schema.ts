/**
 * docs — Drizzle schema, the single source of the module's DDL (ADR 0016 §5): `pnpm migrations gen docs <name>` turns a change
 * here into the next up-migration; tenant isolation and grants are applied by the core's runner (ADR 0008).
 *
 * What people write is the core's (`core.collab_doc`, ADR 0030). `text` is what it said when it last settled, in Markdown.
 */
import { boolean, pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core';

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
