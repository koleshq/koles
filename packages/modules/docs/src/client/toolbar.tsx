/** Formatting by mouse or finger. The same is typed: `# `, `- `, `[ ] `, `> `, ``` ``` ```, **bold**. */
import { useState } from 'react';
import { useEditorState, type Editor } from '@tiptap/react';
import { Icon, type IconName } from '@koles/client';

type Chain = ReturnType<Editor['chain']>;
interface Tool {
  id: string;
  label: string;
  icon: IconName;
  on: (e: Editor) => boolean;
  run: (c: Chain) => Chain;
}

const TOOLS: readonly Tool[] = [
  { id: 'heading', label: 'Heading', icon: 'heading', on: (e) => e.isActive('heading'), run: (c) => c.toggleHeading({ level: 2 }) },
  { id: 'bold', label: 'Bold (⌘B)', icon: 'bold', on: (e) => e.isActive('bold'), run: (c) => c.toggleBold() },
  { id: 'italic', label: 'Italic (⌘I)', icon: 'italic', on: (e) => e.isActive('italic'), run: (c) => c.toggleItalic() },
  { id: 'strike', label: 'Strikethrough', icon: 'strike', on: (e) => e.isActive('strike'), run: (c) => c.toggleStrike() },
  { id: 'list', label: 'List', icon: 'list', on: (e) => e.isActive('bulletList'), run: (c) => c.toggleBulletList() },
  { id: 'numbered', label: 'Numbered list', icon: 'numbered', on: (e) => e.isActive('orderedList'), run: (c) => c.toggleOrderedList() },
  { id: 'checklist', label: 'Checklist', icon: 'checklist', on: (e) => e.isActive('taskList'), run: (c) => c.toggleTaskList() },
  { id: 'quote', label: 'Quote', icon: 'quote', on: (e) => e.isActive('blockquote'), run: (c) => c.toggleBlockquote() },
  { id: 'code', label: 'Code', icon: 'code', on: (e) => e.isActive('codeBlock') || e.isActive('code'), run: (c) => c.toggleCodeBlock() },
];

/** `koles.app` is a link to https://koles.app. */
export const hrefOf = (typed: string) => {
  const t = typed.trim();
  return !t || /^(https?:\/\/|mailto:)/i.test(t) ? t : /^[^\s@/]+@[^\s@/]+$/.test(t) ? `mailto:${t}` : `https://${t}`;
};

const button = (pressed: boolean) => `inline-flex size-7 shrink-0 items-center justify-center rounded-md ${pressed ? 'bg-zinc-200 text-zinc-900' : 'text-zinc-500 hover:bg-zinc-100'}`;

export function Toolbar({ editor }: { editor: Editor }) {
  const active = useEditorState({ editor, selector: ({ editor: e }) => [...TOOLS.filter((t) => t.on(e)).map((t) => t.id), ...(e.isActive('link') ? ['link'] : [])].join() });
  const on = new Set(active.split(','));
  const [link, setLink] = useState<string | null>(null);
  const save = () => {
    const href = hrefOf(link ?? '');
    const c = editor.chain().focus().extendMarkRange('link');
    (href ? c.setLink({ href }) : c.unsetLink()).run();
    setLink(null);
  };
  if (link !== null)
    return (
      <form
        className="flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <input
          // the person has just asked for this field
          // oxlint-disable-next-line jsx-a11y/no-autofocus
          autoFocus
          value={link}
          onChange={(e) => setLink(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Escape') {
              setLink(null);
              editor.commands.focus();
            }
          }}
          placeholder="https://…"
          aria-label="Address of the link"
          data-testid="doc-link-input"
          className="w-64 rounded-md border border-zinc-300 bg-white px-2 py-0.5 text-[13px] outline-none"
        />
        <button type="submit" className="rounded-md px-2 py-0.5 text-[13px] text-zinc-600 hover:bg-zinc-100">
          {link.trim() ? 'Link' : 'Remove the link'}
        </button>
      </form>
    );
  return (
    <div role="toolbar" aria-label="Formatting" className="flex items-center gap-0.5">
      {TOOLS.map((t) => (
        <button key={t.id} type="button" title={t.label} aria-label={t.label} aria-pressed={on.has(t.id)} data-testid={`doc-tool-${t.id}`} onMouseDown={(e) => e.preventDefault()} onClick={() => t.run(editor.chain().focus()).run()} className={button(on.has(t.id))}>
          <Icon name={t.icon} size={15} />
        </button>
      ))}
      <button type="button" title="Link" aria-label="Link" aria-pressed={on.has('link')} data-testid="doc-tool-link" onMouseDown={(e) => e.preventDefault()} onClick={() => setLink(String(editor.getAttributes('link').href ?? ''))} className={button(on.has('link'))}>
        <Icon name="link" size={15} />
      </button>
    </div>
  );
}
