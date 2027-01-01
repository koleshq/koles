/**
 * What a document may hold (ADR 0030 §1): one list for the editor in the browser and for the translation to and from Markdown on
 * the server. Only what Markdown says: anything else would be lost the first time somebody edits the document through the API.
 */
import { Extension, type MarkdownToken } from '@tiptap/core';
import { Code } from '@tiptap/extension-code';
import { CodeBlock } from '@tiptap/extension-code-block';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { StarterKit } from '@tiptap/starter-kit';

/** The name of the document's body inside its Yjs document. */
export const BODY = 'body';

/** Three backticks, or more when the code itself has them: a fence that closes early would turn the rest into text. */
const fenceFor = (code: string) => '`'.repeat(Math.max(3, ...[...code.matchAll(/`+/g)].map((m) => m[0].length + 1)));

const FencedCode = CodeBlock.extend({
  renderMarkdown: (node: { attrs?: { language?: string | null }; content?: Array<{ text?: string }> }) => {
    const code = (node.content ?? []).map((c) => c.text ?? '').join('');
    const fence = fenceFor(code);
    return `${fence}${node.attrs?.language ?? ''}\n${code}\n${fence}`;
  },
});

/** Markdown allows `**bold with `code` in it**`. */
const MixedCode = Code.extend({ excludes: '' });

/** There are no tables yet: one that comes through the API stays readable, as code, instead of vanishing. */
const TableAsCode = Extension.create({
  name: 'tableAsCode',
  markdownTokenName: 'table',
  parseMarkdown: (token: MarkdownToken, h) => h.createNode('codeBlock', { language: null }, [h.createTextNode((token.raw ?? '').trim())]),
});

/** Nor images: a link to it stays. */
const ImageAsLink = Extension.create({
  name: 'imageAsLink',
  markdownTokenName: 'image',
  parseMarkdown: (token: MarkdownToken, h) => h.createTextNode(token.text || token.href || 'image', [{ type: 'link', attrs: { href: token.href } }]),
});

export const extensions = () => [
  StarterKit.configure({
    undoRedo: false, // the collaboration has its own: a person takes back their edits, not other people's
    underline: false,
    code: false,
    codeBlock: false,
    trailingNode: false, // it writes into the document by itself: two people who open it would add two paragraphs
    link: { openOnClick: false, HTMLAttributes: { rel: 'noopener noreferrer nofollow', target: '_blank' } },
  }),
  MixedCode,
  FencedCode,
  TaskList,
  TaskItem.configure({ nested: true }),
  TableAsCode,
  ImageAsLink,
];
