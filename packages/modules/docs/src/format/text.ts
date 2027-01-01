/**
 * A document between its two forms: the Yjs document people write in, and the Markdown that search, lists, MCP and the API read
 * (ADR 0030 §6). Server only, and loaded when a text is first needed: the editor's schema is not small.
 *
 * A change made in Markdown becomes the smallest change of the Yjs document: blocks that say the same stay as they are, so a
 * person who writes in the next paragraph keeps their place, and what they typed in this one is merged and not replaced.
 */
import { getSchema, type JSONContent } from '@tiptap/core';
import { MarkdownManager } from '@tiptap/markdown';
import type { Node } from '@tiptap/pm/model';
import { updateYFragment, yXmlFragmentToProsemirrorJSON } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import { BODY, extensions } from './extensions.ts';

const schema = getSchema(extensions());
const markdown = new MarkdownManager({ extensions: extensions() });

/* ------------------------------------------------------------ Markdown */

/**
 * The serializer writes every `&`, `<`, `>` and `_` in its escaped form. Where Markdown reads them as themselves anyway they stay
 * (`Q&A & co`, `a < b`, `snake_case`): people search for these words, and programs look for them. They pass it as private characters.
 */
const PLAIN = [
  [/&(?!#?[a-z0-9]+;)/gi, '&', '\uE000'],
  [/<(?![a-z/!?])/gi, '<', '\uE001'],
  [/(?<=[^\n])>/g, '>', '\uE002'],
  [/(?<=[\p{L}\p{N}])_(?=[\p{L}\p{N}])/gu, '_', '\uE003'],
] as const;

const veiled = (n: JSONContent): JSONContent => ({
  ...n,
  ...(n.text !== undefined && { text: PLAIN.reduce((s, [at, , as]) => s.replace(at, as), n.text) }),
  ...(n.content && { content: n.content.map(veiled) }),
});
const serialize = (doc: JSONContent) => PLAIN.reduce((s, [, is, as]) => s.replaceAll(as, is), markdown.serialize(veiled(doc)));

function parse(text: string): Node {
  const json = markdown.parse(text.replaceAll('\r\n', '\n'));
  const doc = schema.nodeFromJSON(json.content?.length ? json : { type: 'doc', content: [{ type: 'paragraph' }] });
  doc.check();
  return doc;
}

/* ------------------------------------------------------------ the Yjs document */

const bodyOf = (doc: Y.Doc) => doc.getXmlFragment(BODY);

function open(state: Uint8Array): Y.Doc {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  return doc;
}

const textOf = (doc: Y.Doc) => serialize(yXmlFragmentToProsemirrorJSON(bodyOf(doc)) as JSONContent).trim();

/** What the document says. */
export function toMarkdown(state: Uint8Array): string {
  const doc = open(state);
  try {
    return textOf(doc);
  } finally {
    doc.destroy();
  }
}

/** The change `work` makes, as an update. */
function change(state: Uint8Array, work: (doc: Y.Doc) => void): Uint8Array {
  const doc = open(state);
  try {
    const before = Y.encodeStateVector(doc);
    doc.transact(() => work(doc));
    return Y.encodeStateAsUpdate(doc, before);
  } finally {
    doc.destroy();
  }
}

/** The first edit of a new document: its text, or one empty paragraph — two people must not each begin it. */
export const fromMarkdown = (text: string): Uint8Array => change(new Uint8Array([0, 0]), (doc) => put(doc, parse(text)));

/** The edit that makes a document with this state say `text`. */
export const rewrite = (state: Uint8Array, text: string): Uint8Array => change(state, (doc) => put(doc, parse(text)));

export interface TextEdit {
  find: string;
  replace: string;
  all?: boolean;
}

/** Why an edit cannot be made; the caller can correct it. */
export class EditRefused extends Error {}

/** The edit that replaces the named parts of the text, one after another, and adds `append` at its end. */
export function editText(state: Uint8Array, edits: readonly TextEdit[], append: string | undefined, max = Infinity): Uint8Array {
  const fits = (text: string) => {
    if (text.length > max) throw new EditRefused(`the document would be longer than ${max} characters`);
    return parse(text);
  };
  return change(state, (doc) => {
    for (const e of edits) {
      const text = textOf(doc);
      const parts = text.split(e.find);
      if (parts.length === 1) throw new EditRefused(`the document does not say ${JSON.stringify(short(e.find))}: read its text again and quote it exactly`);
      if (parts.length > 2 && !e.all) throw new EditRefused(`the document says ${JSON.stringify(short(e.find))} ${parts.length - 1} times: quote more of the text around it, or send all: true`);
      put(doc, fits(parts.join(e.replace)));
    }
    if (append?.trim()) {
      const text = textOf(doc);
      put(doc, fits(text ? `${text}\n\n${append}` : append));
    }
  });
}
const short = (s: string) => (s.length > 80 ? `${s.slice(0, 80)}…` : s);

/* ------------------------------------------------------------ the smallest change */

const meta = () => ({ mapping: new Map(), isOMark: new Map() });
/** Blocks inside these are compared one by one, like those of the document itself. */
const CONTAINERS = new Set(['bulletList', 'orderedList', 'taskList', 'listItem', 'taskItem', 'blockquote']);
const ITEMS = new Set(['listItem', 'taskItem']);

const put = (doc: Y.Doc, next: Node) => align(doc, bodyOf(doc), (yXmlFragmentToProsemirrorJSON(bodyOf(doc)) as JSONContent).content ?? [], next, 'doc');

/** What a block says: two that are written the same way are the same, whatever the editor keeps about them. */
function saying(block: JSONContent, parent: string): string {
  const alone = ITEMS.has(block.type!) ? { type: parent, content: [block] } : block;
  return `${block.type}:${serialize({ type: 'doc', content: [alone] })}`;
}

/** Makes `target`, which holds the blocks `now`, hold those of `next`; the ones in both are not touched. */
function align(doc: Y.Doc, target: Y.XmlFragment, now: JSONContent[], next: Node, parent: string) {
  const kids = target.toArray();
  if (kids.length !== now.length || kids.some((y) => !(y instanceof Y.XmlElement))) {
    updateYFragment(doc, target as never, next, meta());
    return;
  }
  const old = now.map((b) => saying(b, parent));
  const want = next.children.map((b) => saying(b.toJSON() as JSONContent, parent));
  // From the end, so that the places before stay where they are.
  for (const h of hunks(old, want).toReversed()) {
    const both = Math.min(h.oldTo - h.oldFrom, h.newTo - h.newFrom);
    const fresh = next.children.slice(h.newFrom + both, h.newTo);
    target.delete(h.oldFrom + both, h.oldTo - h.oldFrom - both);
    insert(doc, target, h.oldFrom + both, fresh);
    for (let i = both - 1; i >= 0; i--) {
      const at = h.oldFrom + i;
      const block = next.child(h.newFrom + i);
      const y = target.get(at) as Y.XmlElement;
      if (y.nodeName !== block.type.name) {
        target.delete(at, 1);
        insert(doc, target, at, [block]);
      } else if (CONTAINERS.has(y.nodeName)) {
        for (const [k, v] of Object.entries(block.attrs)) if (v === null || v === undefined) y.removeAttribute(k);
          else if ((y.getAttribute(k) as unknown) !== v) y.setAttribute(k, v as string);
        align(doc, y, now[at]!.content ?? [], block, y.nodeName);
      } else updateYFragment(doc, y as never, block, meta());
    }
  }
}

function insert(doc: Y.Doc, target: Y.XmlFragment, at: number, blocks: readonly Node[]) {
  if (!blocks.length) return;
  const made = blocks.map((b) => new Y.XmlElement(b.type.name));
  target.insert(at, made);
  made.forEach((y, i) => updateYFragment(doc, y as never, blocks[i]!, meta()));
}

interface Hunk {
  oldFrom: number;
  oldTo: number;
  newFrom: number;
  newTo: number;
}

/** Where two lists differ, by their longest common part. Past this many cells — everything between the equal ends. */
const LCS_CELLS = 4_000_000;
export function hunks(a: readonly string[], b: readonly string[]): Hunk[] {
  let from = 0;
  while (from < a.length && from < b.length && a[from] === b[from]) from++;
  let end = 0;
  while (end < a.length - from && end < b.length - from && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const n = a.length - from - end;
  const m = b.length - from - end;
  if (!n && !m) return [];
  if (!n || !m || n * m > LCS_CELLS) return [{ oldFrom: from, oldTo: from + n, newFrom: from, newTo: from + m }];
  const w = m + 1;
  const len = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) len[i * w + j] = a[from + i] === b[from + j] ? len[(i + 1) * w + j + 1]! + 1 : Math.max(len[(i + 1) * w + j]!, len[i * w + j + 1]!);
  const out: Hunk[] = [];
  let [i, j, i0, j0] = [0, 0, 0, 0];
  const close = () => {
    if (i > i0 || j > j0) out.push({ oldFrom: from + i0, oldTo: from + i, newFrom: from + j0, newTo: from + j });
  };
  while (i < n && j < m) {
    if (a[from + i] === b[from + j]) {
      close();
      [i0, j0] = [++i, ++j];
    } else if (len[(i + 1) * w + j]! >= len[i * w + j + 1]!) i++;
    else j++;
  }
  [i, j] = [n, m];
  close();
  return out;
}
