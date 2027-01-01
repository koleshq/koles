/**
 * Documents. Their text is a Yjs document in the core (`ctx.collab`, ADR 0030): a command that changes it adds an edit, like a
 * person who types, so what others write meanwhile stays. Every command that reads the text holds it (`lock`) until it ends.
 */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { AUDIENCE_MEMBERS, defineCommand, KolesError, type CommandContext } from '@koles/core';
import { doc } from '../schema.ts';
import { DOC, inputs, TEXT_MAX, type DocData } from '../shared.ts';

type DocRow = typeof doc.$inferSelect;
const format = () => import('../format/text.ts');
const iso = (s: string) => new Date(s).toISOString();
const now = () => new Date().toISOString();

function publish(ctx: CommandContext, d: DocRow) {
  const data: DocData = { private: d.isPrivate, text: d.text, createdBy: d.createdBy, createdAt: iso(d.createdAt), editedBy: d.editedBy, editedAt: iso(d.editedAt) };
  ctx.entity({
    id: d.id,
    type: DOC,
    title: d.title,
    state: 'open',
    audience: d.isPrivate ? [d.createdBy] : [AUDIENCE_MEMBERS, d.createdBy],
    data: { ...data },
    deleted: !!d.deletedAt,
  });
}

async function rowOf(ctx: CommandContext, id: string, opts: { deleted?: boolean } = {}): Promise<DocRow> {
  const [d] = await ctx.db.select().from(doc).where(eq(doc.id, id)).for('update');
  if (!d || (d.deletedAt && !opts.deleted)) throw new KolesError('not_found', 'document not found');
  return d;
}

async function save(ctx: CommandContext, id: string, set: Partial<DocRow>) {
  const [d] = await ctx.db.update(doc).set(set).where(eq(doc.id, id)).returning();
  publish(ctx, d!);
}

/** Adds `update` to the text and says what it says now, in the same transaction: whoever sent it reads their own change. */
async function change(ctx: CommandContext, id: string, state: Uint8Array, seq: number, update: Uint8Array, set: Partial<DocRow> = {}) {
  const { mergeUpdates } = await import('yjs');
  const { toMarkdown } = await format();
  const at = (await ctx.collab.append(id, update)) || seq;
  await save(ctx, id, { ...set, text: toMarkdown(mergeUpdates([state, update])), editedBy: ctx.actorId, editedAt: now() });
  await ctx.collab.settle(id, at);
}

export const docCommands = {
  'docs.doc.create': defineCommand({
    input: inputs.create,
    description: 'Create a document people of the space write together; `private` — only its author sees it',
    action: 'doc.create',
    effect: 'write',
    examples: [{ title: 'Launch plan', text: '# Goals\n\n- ship the beta' }],
    handler: async (ctx, i) => {
      const { fromMarkdown, toMarkdown } = await format();
      const id = i.id ?? randomUUID();
      const first = fromMarkdown(i.text ?? '');
      const [d] = await ctx.db
        .insert(doc)
        .values({ id, tenantId: ctx.tenantId, title: i.title, text: toMarkdown(first), isPrivate: !!i.private, createdBy: ctx.actorId, editedBy: ctx.actorId })
        .returning();
      await ctx.collab.settle(id, await ctx.collab.append(id, first));
      publish(ctx, d!);
      return { id };
    },
  }),

  'docs.doc.update': defineCommand({
    input: inputs.update,
    description: 'Rename a document, or make it private or open to the space (its author only). Its text: docs.doc.edit, docs.doc.write',
    action: 'doc.edit',
    effect: 'write',
    target: (i) => i.id,
    handler: async (ctx, i) => {
      const d = await rowOf(ctx, i.id);
      const set: Partial<DocRow> = {};
      if (i.title !== undefined && i.title !== d.title) set.title = i.title;
      if (i.private !== undefined && i.private !== d.isPrivate) {
        if (d.createdBy !== ctx.actorId) throw new KolesError('forbidden', 'only its author decides who sees a document');
        set.isPrivate = i.private;
      }
      if (Object.keys(set).length) await save(ctx, i.id, set);
      return { id: i.id };
    },
  }),

  'docs.doc.edit': defineCommand({
    input: inputs.edit,
    description: 'Change parts of a document’s text, or add to its end, without touching what other people write in it meanwhile. Works on the text as it is now and needs no version',
    action: 'doc.edit',
    effect: 'write',
    target: (i) => i.id,
    examples: [{ id: '5b0c0f5e-8c1f-4f0e-9a55-3f1f6f0a7b11', edits: [{ find: '- [ ] Book the venue', replace: '- [x] Book the venue' }] }, { id: '5b0c0f5e-8c1f-4f0e-9a55-3f1f6f0a7b11', append: '## Notes' }],
    handler: async (ctx, i) => {
      if (!i.edits?.length && !i.append?.trim()) throw new KolesError('bad_input', 'send edits, append, or both');
      const { editText, EditRefused } = await format();
      const t = await ctx.collab.read(i.id, { lock: true });
      await rowOf(ctx, i.id);
      let update: Uint8Array;
      try {
        update = editText(t.state, i.edits ?? [], i.append, TEXT_MAX);
      } catch (e) {
        throw e instanceof EditRefused ? new KolesError('bad_input', e.message) : e;
      }
      await change(ctx, i.id, t.state, t.seq, update);
      return { id: i.id };
    },
  }),

  'docs.doc.write': defineCommand({
    input: inputs.write,
    description: 'Replace a document’s whole text with `text`, made from the version in expectedVersion (required). What people typed since is merged in. For a small change docs.doc.edit is better',
    action: 'doc.edit',
    effect: 'write',
    target: (i) => i.id,
    handler: async (ctx, i) => {
      // The bus compares the version: a text that settled after it was read is refused there (`version_conflict`).
      if (ctx.expectedVersion === undefined) throw new KolesError('bad_input', 'the text is replaced whole: read the document first and send its version as expectedVersion, next to input');
      const { rewrite } = await format();
      const t = await ctx.collab.read(i.id, { lock: true });
      await rowOf(ctx, i.id);
      // The author of `text` read the settled one: only what differs from it is theirs.
      await change(ctx, i.id, t.state, t.seq, rewrite(t.settled, i.text));
      return { id: i.id };
    },
  }),

  'docs.doc.settle': defineCommand({
    input: inputs.byId,
    description: 'Put what people wrote into the document’s own fields: search, lists and the API read it there',
    system: true,
    handler: async (ctx, i) => {
      const t = await ctx.collab.read(i.id, { lock: true });
      const [d] = await ctx.db.select().from(doc).where(eq(doc.id, i.id)).for('update');
      if (!d || d.deletedAt) return { id: i.id };
      const { toMarkdown } = await format();
      const text = toMarkdown(t.state);
      if (text !== d.text) await save(ctx, i.id, { text, editedBy: t.editedBy ?? d.editedBy, editedAt: t.editedAt ?? now() });
      await ctx.collab.settle(i.id, t.seq);
      return { id: i.id };
    },
  }),

  'docs.doc.delete': defineCommand({
    input: inputs.byId,
    description: 'Move a document to Trash: its author, or an admin of the space',
    action: 'doc.delete',
    effect: 'destructive',
    target: (i) => i.id,
    handler: async (ctx, i) => {
      const d = await rowOf(ctx, i.id);
      if (d.createdBy !== ctx.actorId && !ctx.can('doc.manage')) throw new KolesError('forbidden', 'only its author or an admin may delete a document');
      await save(ctx, i.id, { deletedAt: now() });
      return { id: i.id };
    },
  }),

  'docs.doc.restore': defineCommand({
    input: inputs.byId,
    description: 'Bring a document back from Trash: its author, or an admin of the space',
    action: 'doc.delete',
    effect: 'write',
    handler: async (ctx, i) => {
      const t = await ctx.collab.read(i.id, { lock: true });
      const d = await rowOf(ctx, i.id, { deleted: true });
      if (d.createdBy !== ctx.actorId && (d.isPrivate || !ctx.can('doc.manage'))) throw new KolesError('not_found', 'document not found');
      if (!d.deletedAt) return { id: i.id };
      // What was typed in its last seconds had no time to settle.
      const { toMarkdown } = await format();
      await save(ctx, i.id, { deletedAt: null, text: toMarkdown(t.state) });
      await ctx.collab.settle(i.id, t.seq);
      return { id: i.id };
    },
  }),

  'docs.doc.revert': defineCommand({
    input: inputs.revert,
    description: 'Undo: the document as it was; what people typed since stays',
    action: 'doc.edit',
    effect: 'write',
    sources: ['undo'],
    ai: false,
    target: (i) => i.id,
    handler: async (ctx, i) => {
      const { rewrite } = await format();
      const t = await ctx.collab.read(i.id, { lock: true });
      const d = await rowOf(ctx, i.id);
      await change(ctx, i.id, t.state, t.seq, rewrite(t.settled, i.text), { title: i.title, ...(d.createdBy === ctx.actorId && { isPrivate: i.private }) });
      return { id: i.id };
    },
  }),
};
