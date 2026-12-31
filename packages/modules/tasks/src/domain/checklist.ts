/**
 * The description of a task is markdown-lite (prototype views/TaskView.tsx:312-392): runs of text, and `- [ ] item` /
 * `- [x] item` lines that render as live checkboxes — ticked without entering edit mode by `tasks.task.check` (one Undo). A checklist in the text is not tasks: it has no owner and no date.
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

/**
 * The description with one checklist item ticked or unticked. The item is named by its text and the line it was seen on:
 * someone may have edited the text around it since, so it is the item of that text nearest to that line. Null — it is not
 * there any more.
 */
export function setCheckLine(description: string, item: { line: number; text: string }, done: boolean): string | null {
  const lines = description.split('\n');
  let at = -1;
  lines.forEach((l, n) => {
    if (CHECK_LINE.exec(l)?.[3] === item.text && (at < 0 || Math.abs(n - item.line) < Math.abs(at - item.line))) at = n;
  });
  const m = CHECK_LINE.exec(lines[at] ?? '');
  if (!m) return null;
  if ((m[2] !== ' ') === done) return description;
  lines[at] = `${m[1]}- [${done ? 'x' : ' '}] ${m[3]}`;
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
