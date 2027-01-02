/** docs — what the server and the browser share: the entity type, its snapshot and the inputs of the commands. */
import { z } from 'zod';

export const DOC = 'docs.doc';
export const TITLE_MAX = 300;
/** Characters of a text sent whole. What people type is bounded by the core (`COLLAB_LIMITS`). */
export const TEXT_MAX = 200_000;

/** Named versions of one document: they are kept for good, so there is an end to them. */
export const NAMED_MAX = 200;
/** Versions one answer lists. */
export const VERSIONS_PAGE = 50;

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

/** A version of the text as `docs.doc.versions` lists it. */
export interface DocVersion {
  id: string;
  /** Null — it was kept by itself, and goes after a while. */
  name: string | null;
  namedBy: string | null;
  editedBy: string;
  editedAt: string;
  keptAt: string;
}

/** The answer of `docs.doc.versions`, the last kept first; `days` — how long those without a name stay. */
export interface DocVersions {
  versions: DocVersion[];
  more: boolean;
  days: number;
}

/** The answer of `docs.doc.version`: a version's text, and the one it would replace. Absent — a field closed to the reader. */
export interface DocVersionText {
  id: string;
  version: DocVersion;
  text?: string;
  current: { id: string; text?: string };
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
  none: z.strictObject({}),
  name: z.strictObject({
    id,
    version: id.optional().describe('One from docs.doc.versions; absent — the text as it is now'),
    name: z.string().trim().min(1).max(100).nullable().describe('null takes the name of a version away: it goes with the others when its time comes'),
  }),
  version: z.strictObject({ id, version: id }),
  versions: z.strictObject({ id, before: z.iso.datetime().optional().describe('`keptAt` of the last one you have: what is older') }),
  revert: z.strictObject({ id, title, text, private: z.boolean() }),
};
