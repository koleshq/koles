/**
 * The description of a task is markdown-lite (prototype views/TaskView.tsx:312-392): runs of text, and `- [ ] item` /
 * `- [x] item` lines that render as live checkboxes — ticked without entering edit mode, as an ordinary
 * `tasks.task.update {description}` (one Undo). A checklist in the text is not tasks: it has no owner and no date.
 */

export const CHECK_LINE = /^(\s*)[-*] \[( |x|X)\] (.*)$/;

export type DescBlock = { kind: 'text'; text: string } | { kind: 'check'; line: number; done: boolean; text: string };

export function descriptionBlocks(description: string): DescBlock[] {
  const out: DescBlock[] = [];
  description.split('\n').forEach((l, line) => {
    const m = CHECK_LINE.exec(l);
    const last = out.at(-1);
    if (m) out.push({ kind: 'check', line, done: m[2] !== ' ', text: m[3]! });
    else if (last?.kind === 'text') last.text += `\n${l}`;
    else out.push({ kind: 'text', text: l });
  });
  return out;
}

/** The description with one checklist line flipped; unchanged when that line is not a checkbox. */
export function toggleCheckLine(description: string, line: number): string {
  const lines = description.split('\n');
  const m = CHECK_LINE.exec(lines[line] ?? '');
  if (!m) return description;
  lines[line] = `${m[1]}- [${m[2] === ' ' ? 'x' : ' '}] ${m[3]}`;
  return lines.join('\n');
}

export function checklistProgress(description: string): { done: number; total: number } {
  const checks = descriptionBlocks(description).filter((b) => b.kind === 'check');
  return { done: checks.filter((c) => c.kind === 'check' && c.done).length, total: checks.length };
}

/** Inline markdown-lite of a text run: **bold**, *italic*, `code`, and links (http…). */
export type Inline = { kind: 'text' | 'bold' | 'italic' | 'code'; text: string } | { kind: 'link'; text: string; href: string };

export function inlineMarkdown(text: string): Inline[] {
  const out: Inline[] = [];
  const re = /(\*\*[^*\n]+\*\*)|(`[^`\n]+`)|(\*[^*\n]+\*)|(https?:\/\/[^\s)]+)/g;
  let at = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > at) out.push({ kind: 'text', text: text.slice(at, m.index) });
    const s = m[0];
    if (m[1]) out.push({ kind: 'bold', text: s.slice(2, -2) });
    else if (m[2]) out.push({ kind: 'code', text: s.slice(1, -1) });
    else if (m[3]) out.push({ kind: 'italic', text: s.slice(1, -1) });
    else out.push({ kind: 'link', text: s, href: s });
    at = m.index + s.length;
  }
  if (at < text.length) out.push({ kind: 'text', text: text.slice(at) });
  return out;
}
