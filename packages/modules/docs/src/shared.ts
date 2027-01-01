/** docs — what the server and the browser share: the entity type, its snapshot and the inputs of the commands. */
import { z } from 'zod';

export const DOC = 'docs.doc';
export const TITLE_MAX = 300;
/** Characters of a text sent whole. What people type is bounded by the core (`COLLAB_LIMITS`). */
export const TEXT_MAX = 200_000;

/** The `docs.doc` snapshot. */
export interface DocData {
  /** Only its author sees it; otherwise every member of the space but guests. */
  private: boolean;
  /** The text in Markdown, as it last settled (ADR 0030 §4). Not sent to the browser: the editor has the document itself. */
  text?: string;
  createdBy: string;
  createdAt: string;
  /** Of the text, not of the title. */
  editedBy: string;
  editedAt: string;
}

const id = z.uuid();
const title = z.string().trim().min(1).max(TITLE_MAX);
const text = z.string().max(TEXT_MAX);

export const inputs = {
  create: z.strictObject({ id: id.optional(), title, text: text.optional().describe('Markdown'), private: z.boolean().optional() }),
  update: z.strictObject({ id, title: title.optional(), private: z.boolean().optional() }),
  edit: z.strictObject({
    id,
    edits: z
      .array(z.strictObject({ find: z.string().min(1).max(TEXT_MAX), replace: text, all: z.boolean().optional() }))
      .max(50)
      .optional()
      .describe('Parts of the Markdown to replace, one after another; `find` is quoted exactly and occurs once, or send `all`'),
    append: text.optional().describe('Markdown to add at the end'),
  }),
  write: z.strictObject({ id, text: text.describe('The whole text in Markdown') }),
  byId: z.strictObject({ id }),
  revert: z.strictObject({ id, title, text, private: z.boolean() }),
};
