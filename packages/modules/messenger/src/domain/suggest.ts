/**
 * The messenger's quiet AI hints, deterministic and local (plan § M2; mod-messenger-ux «AI в интерфейсе — рядом, а не
 * поперёк»): nothing here writes, nothing leaves the browser.
 *
 *   looksLike        a message that reads like a decision or a task → the extract chip under it (“Looks like a decision →
 *                    Record”). Only the trigger: the prefilled form comes from the server's extraction (ADR 0018 §4, K5
 *                    `extractPlan`, the same rules), the person confirms. Port of the prototype's `ai/local.ts#extract`.
 *   suggestTitle     a title for a topic that has none (prototype `topicTitle`): shown with Accept / Edit; accepted, it is
 *                    written by `messenger.topic.setTitle` with the AI mark.
 */

/** The same triggers as the server's extraction (`packages/core/kernel/src/ai/extract.ts`), English and Russian. */
export const DECISION_RE =
  /(?:^|[^\p{L}])(decided|decision|let'?s go with|let'?s do|agreed|we'?ll go with|going with|we keep|final call|no .{3,40} until|решили|решено|договорились|окончательно|решение)(?=$|[^\p{L}])/iu;
const TASK_TRIGGER =
  /(?:^|[^\p{L}])(?:we (?:still )?need (?:someone )?to|someone (?:should|needs to|has to)|we should|you should|(?:can|could|would) (?:you|someone)|please|todo:?|action item:?|i can take|i'?ll take|i'?ll (?:write|do|fix|add|handle)|remind me to|need to|has to be done|нужно|надо|необходимо|можешь|можете|сможешь|пожалуйста|я возьму|возьму на себя|давай(?:те)?)\s+/iu;
const IMPERATIVE =
  /^(?:add|fix|write|update|review|send|create|check|move|remove|ship|test|draft|prepare|schedule|set up|setup|rename|document|investigate|clean up|migrate|design|mock|approve|run|book|call|ask|follow up|finish|merge|deploy|сделай|напиши|проверь|отправь|подготовь|исправь|добавь|позвони|согласуй|обнови)(?=$|[^\p{L}])/iu;

/** The text of a message without its markup, one line. */
export const plain = (s: string) =>
  s
    .replace(/```[\s\S]*?```/g, (m) => m.slice(3, -3))
    .replace(/^>.*$/gm, '') // a quote is someone else's words
    .replace(/(\*\*|__|~~|`)/g, '')
    .trim();

export function sentences(text: string): string[] {
  return plain(text)
    .split(/(?<=[.?!…])\s+|\n+|\s+—\s+(?=\p{Lu})/u)
    .map((x) => x.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const words = (s: string) => s.split(/\s+/).filter(Boolean).length;

/**
 * What was decided in a sentence that says so (“Decided: we ship on Oct 14.” → “We ship on Oct 14”); a sentence of three
 * words or fewer (“Agreed.”) gives the next one. null — no decision (a question is not one).
 */
export function decisionIn(text: string): string | null {
  const ss = sentences(text);
  for (let i = 0; i < ss.length; i++) {
    const s = ss[i]!;
    if (!DECISION_RE.test(s) || s.endsWith('?')) continue;
    let body = words(s) <= 3 && ss[i + 1] ? ss[i + 1]! : s;
    body = body
      .replace(/^(ok(ay)?|so|agreed|decided|decision|final call|решили|решено|договорились|решение)(?=$|[^\p{L}])[\s,.:—–-]*/iu, '')
      .replace(/^(we (have )?decided (to|that)|let'?s go with|let'?s|we'?ll go with|going with|мы решили|решили)\s+/iu, '')
      .replace(/@\S+\s+owns.*$/i, '')
      .replace(/[.!]+$/, '')
      .trim();
    if (words(body) < 3) continue;
    return capital(body);
  }
  return null;
}

/** A task's title in a sentence that asks for one (a request, a volunteer, an imperative); null — none. */
export function taskIn(text: string): string | null {
  for (const s of sentences(text)) {
    const trig = TASK_TRIGGER.exec(s);
    let title = '';
    if (trig) {
      const after = s.slice(trig.index + trig[0].length);
      const taking = /take|возьму/i.test(trig[0]);
      if (taking && /^(it|this|that|это)(?=$|[^\p{L}])/iu.test(after)) continue;
      title = `${taking && !/возьму/i.test(trig[0]) ? 'take ' : ''}${after.replace(/^(to|please)\s+/i, '').split(/,\s*/)[0]}`;
    } else {
      const bare = s.replace(/^@\S+\s+/, '').replace(/^\p{Lu}\p{L}+\s*[,:—–-]\s*/u, '');
      if (IMPERATIVE.test(bare)) title = bare;
    }
    title = title
      .replace(/\s+(before|so that|so|because|if|when|once|since|чтобы|потому что|если|когда)(?=$|[^\p{L}]).*$/iu, '')
      .replace(/\s+(by|on|until|due|до|к)\s+(today|tomorrow|mon|tue|wed|thu|fri|sat|sun|next|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|\d|сегодня|завтра).*$/iu, '')
      .replace(/\s+(today|tomorrow|сегодня|завтра)(?=$|[^\p{L}]).*$/iu, '')
      .replace(/[.?!…]+$/, '')
      .trim();
    if (words(title) < 2) continue;
    return capital(title.split(/\s+/).slice(0, 11).join(' '));
  }
  return null;
}

export type LooksLike = { kind: 'decision' | 'task'; title: string };

/** The extract chip's question: does this message read like a decision (first) or a task? */
export function looksLike(body: string): LooksLike | null {
  if (!body.trim()) return null;
  const d = decisionIn(body);
  if (d) return { kind: 'decision', title: d };
  const t = taskIn(body);
  return t ? { kind: 'task', title: t } : null;
}

const TRAIL = new Set(['the', 'a', 'an', 'of', 'for', 'to', 'in', 'on', 'with', 'and', 'or', 'is', 'are', 'at', 'by', 'from', 'that', 'this', 'we', 'our', 'instead', 'but', 'so', 'if', 'и', 'в', 'на', 'с', 'по', 'для', 'что', 'а', 'но']);

/**
 * A title for a topic from its first message (prototype `topicTitle`): no lead-in (“Quick question:”), no mentions, the
 * first sentence of three words or more — for a question with a lead clause, the question itself —, at most 10 words, no
 * dangling article or preposition at the end, a question keeps its “?”. An empty text → “New topic”.
 */
export function suggestTitle(text: string): string {
  let s = plain(text)
    .replace(/\s+/g, ' ')
    .replace(/[_>]/g, '')
    .replace(/^(quick one|quick question|checking in|fyi|heads up|psa|question|q|update|idea|proposal|вопрос|идея)\s*[:—–-]\s*/i, '')
    .replace(/@[\p{L}\p{N}._-]+\s*/gu, '')
    .trim();
  const ss = sentences(s);
  s = ss.find((x) => words(x) >= 3) ?? ss[0] ?? s;
  const q = s.trim().endsWith('?');
  if (q && s.includes(', ')) {
    const tail = s.slice(s.lastIndexOf(', ') + 2);
    if (words(tail) >= 3) s = tail;
  }
  s = s.replace(/^(can|could) (someone|anyone|you)\s+/i, '').replace(/^(so|ok|okay|hey all|hi all|morning all|hi|hey)[,\s]+/i, '');
  const all = s.replace(/[.?!:;,]+$/, '').split(/\s+/).filter(Boolean);
  const cut = all.slice(0, 10);
  if (all.length > 10 && /^\d/.test(all[10]!)) cut.push(all[10]!);
  while (cut.length > 3 && TRAIL.has(cut.at(-1)!.toLowerCase())) cut.pop();
  const title = cut.join(' ').replace(/[,:;—–-]+$/, '');
  if (!title) return 'New topic';
  return q && cut.length === all.length ? `${capital(title)}?` : capital(title);
}
