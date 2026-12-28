/**
 * Deterministic text parsing for the fake provider (ADR 0016 §4: fake is the default, tests and e2e run on it) — and a
 * pre-pass any provider may use: pasted text → lines, date words → a date, a filler-free rewrite. No model, no network.
 */

/** `YYYY-MM-DD` plus `days`, in UTC (dates here are calendar days, not instants). */
export function addDays(day: string, days: number): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

const weekday = (day: string) => {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 = Sunday
};

const WEEKDAYS: Array<[RegExp, number]> = [
  [/^(?:sunday|sun|воскресенье)$/i, 0],
  [/^(?:monday|mon|понедельник)$/i, 1],
  [/^(?:tuesday|tue|вторник)$/i, 2],
  [/^(?:wednesday|wed|среда|среду)$/i, 3],
  [/^(?:thursday|thu|четверг)$/i, 4],
  [/^(?:friday|fri|пятница|пятницу)$/i, 5],
  [/^(?:saturday|sat|суббота|субботу)$/i, 6],
];

// `\b` is ASCII-only in JS, so word edges are spelled out: start or whitespace before, end/space/punctuation after.
const B = '(?:^|\\s)';
const E = '(?=$|[\\s,.;!?])';
const PREP = '(?:(?:by|on|due|until|до|к|в|во|на)\\s+)?';

const DATE_RULES: Array<{ re: RegExp; at: (m: RegExpExecArray, today: string) => string | null }> = [
  { re: new RegExp(`${B}${PREP}(\\d{4}-\\d{2}-\\d{2})${E}`, 'iu'), at: (m) => (Number.isNaN(Date.parse(m[1]!)) ? null : m[1]!) },
  { re: new RegExp(`${B}${PREP}(?:the\\s+)?(?:day after tomorrow|послезавтра)${E}`, 'iu'), at: (_m, t) => addDays(t, 2) },
  { re: new RegExp(`${B}${PREP}(?:tomorrow|завтра)${E}`, 'iu'), at: (_m, t) => addDays(t, 1) },
  { re: new RegExp(`${B}${PREP}(?:today|tonight|сегодня)${E}`, 'iu'), at: (_m, t) => t },
  { re: new RegExp(`${B}(?:next week|на следующей неделе)${E}`, 'iu'), at: (_m, t) => addDays(t, ((8 - weekday(t)) % 7) || 7) },
  { re: new RegExp(`${B}(?:in|через)\\s+(\\d{1,3})\\s+(?:days?|дн(?:я|ей)|день)${E}`, 'iu'), at: (m, t) => addDays(t, Number(m[1])) },
  {
    re: new RegExp(`${B}${PREP}(?:next\\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tue|wed|thu|fri|sat|понедельник|вторник|среду|среда|четверг|пятницу|пятница|субботу|суббота|воскресенье)${E}`, 'iu'),
    at: (m, t) => {
      const want = WEEKDAYS.find(([re]) => re.test(m[1]!))![1];
      return addDays(t, ((want - weekday(t) + 7) % 7) || 7); // the next such day, never today
    },
  },
];

/** Date words in a line → the date and the line without them. `today` is the caller's calendar day. */
export function extractDate(text: string, today: string): { text: string; date: string | null } {
  for (const rule of DATE_RULES) {
    const m = rule.re.exec(text);
    if (!m) continue;
    const date = rule.at(m, today);
    if (!date) continue;
    const rest = tidy(text.slice(0, m.index) + ' ' + text.slice(m.index + m[0].length));
    return { text: rest || text.trim(), date };
  }
  return { text: text.trim(), date: null };
}

const tidy = (s: string) =>
  s
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;!?])/g, '$1')
    .replace(/^[\s,.;:–—-]+|[\s,;:–—-]+$/g, '')
    .trim();

export const capitalize = (s: string) => (s ? s[0]!.toLocaleUpperCase() + s.slice(1) : s);

/** Pasted text → items: one per non-empty line, list markers (`-`, `*`, `•`, `1.`, `[ ]`) stripped. */
export function splitLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) =>
      l
        .replace(/^\s*(?:[-*•–]\s+|\d{1,3}[.)]\s+|\[[ xX]?\]\s*)/, '')
        .replace(/^\s*(?:[-*•–]\s+)/, '')
        .trim(),
    )
    .filter(Boolean);
}

const FILLER = /^(?:please|pls|kindly|i need to|we need to|need to|i have to|we have to|have to|todo:?|пожалуйста|плиз|надо|нужно|мне нужно|нам нужно)\s+/i;
const TRAILING = /(?:\s*(?:,\s*)?(?:please|пожалуйста))?[\s.!]*$/i;

/** The inline assistant's deterministic “rephrase”: fillers out, whitespace collapsed, a capital first letter, no final period. */
function rephraseLine(line: string): string {
  let s = line.replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 3 && FILLER.test(s); i++) s = s.replace(FILLER, '');
  return capitalize(s.replace(TRAILING, '').trim());
}

export function rephrase(text: string): string {
  const lines = text.split(/\r?\n/);
  if (lines.length === 1) return rephraseLine(text);
  const out: string[] = [];
  for (const l of lines) {
    const r = l.trim() ? rephraseLine(l) : '';
    if (r === '' && out.at(-1) === '') continue; // one blank line between paragraphs at most
    out.push(r);
  }
  return out.join('\n').trim();
}

/** Recognised single-line requests of the fake provider. */
export type Parsed =
  | { kind: 'task'; title: string; date: string | null }
  | { kind: 'breakdown'; title: string }
  | { kind: 'complete'; title: string }
  | { kind: 'none' };

const TASK_RE = [
  /^(?:please\s+)?(?:create|add|make|new)\s+(?:a\s+|new\s+|the\s+)*(?:task|todo|to-do)(?:\s+to\b|\s*[:–—-])?\s*(.+)$/i,
  /^(?:task|todo|задача)(?:\s*[:–—-]\s*|\s+)(.+)$/i,
  /^(?:пожалуйста\s+)?(?:создай|создать|добавь|добавить|сделай|новая)\s+(?:новую\s+)?задачу\s*[:–—-]?\s*(.+)$/i,
  /^(?:remind me to|напомни(?:\s+мне)?)\s+(.+)$/i,
];
const BREAKDOWN_RE = [/^(?:please\s+)?(?:break down|break|split|decompose)\s+(?:the\s+task\s+)?(.+?)(?:\s+into\s+(?:sub)?tasks|\s+into\s+steps)?$/i, /^(?:разбей|разбить|раздели|декомпозируй)\s+(?:задачу\s+)?(.+?)(?:\s+на\s+(?:под)?задачи|\s+на\s+шаги)?$/i];
const COMPLETE_RE = [/^(?:mark\s+)?(?:done|complete|finish|close)\s*[:–—-]?\s*(.+?)(?:\s+as\s+done)?$/i, /^(?:закрой|заверши|выполни|выполнено)\s*[:–—-]?\s*(?:задачу\s+)?(.+)$/i];

const unquote = (s: string) => s.trim().replace(/^["“«'](.*)["”»']$/s, '$1').trim();

/** One line → what the fake provider should do with it. `plainIsTask`: a bare line is a task (quick entry). */
export function parseLine(line: string, today: string, plainIsTask: boolean): Parsed {
  const text = line.trim();
  for (const re of BREAKDOWN_RE) {
    const m = re.exec(text);
    if (m) return { kind: 'breakdown', title: unquote(m[1]!) };
  }
  for (const re of COMPLETE_RE) {
    const m = re.exec(text);
    if (m) return { kind: 'complete', title: unquote(m[1]!) };
  }
  for (const re of TASK_RE) {
    const m = re.exec(text);
    if (m) return task(m[1]!, today);
  }
  return plainIsTask ? task(text, today) : { kind: 'none' };
}

function task(raw: string, today: string): Parsed {
  const { text, date } = extractDate(unquote(raw), today);
  return { kind: 'task', title: capitalize(text).slice(0, 500), date };
}

/** The fake “break down”: three deterministic steps, in the language of the title. */
export function breakdownParts(title: string): string[] {
  return /[а-яё]/i.test(title) ? ['Уточнить цель', 'Сделать основную часть', 'Проверить результат'] : ['Clarify the goal', 'Do the main part', 'Review the result'];
}

/* ------------------------------------------------------------------ AI v1 text helpers (ask, catch-up, extract) */

/** Plain text of RichText markup: no emphasis marks, one space between words. */
export const plain = (s: string) =>
  s
    .replace(/```[\s\S]*?```/g, (m) => m.slice(3, -3))
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/** Sentences of a text: split after . ? ! and at line breaks. */
export function sentences(text: string): string[] {
  return text
    .replace(/(\*\*|__|~~|`)/g, '')
    .split(/(?<=[.?!…])\s+|\n+|\s+—\s+(?=\p{Lu})/u)
    .map((x) => x.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

/** At most `n` characters, cut at a word edge with “…”. */
export const clip = (s: string, n = 150) => (s.length > n ? `${s.slice(0, n - 1).replace(/\s+\S*$/, '')}…` : s);

const STOPWORDS = new Set(
  'a an the and or but if then so of to in on at by for with from as is are was were be been being it its this that these those i you he she we they me my your our their us them what which who whom when where why how do does did done have has had can could should would will shall may might must not no yes up out about into over after before than too very just also there here all any some more most other such only own same few each both again further once don now let lets ok okay hey hi pls please thanks thank one two'
    .concat(' и в во не что он на я с со как а то все она так его но да ты к у же вы за бы по только ее мне было вот от меня еще нет о из ему теперь когда даже ну вдруг ли если уже или ни быть был него до вас нибудь опять уж вам ведь там потом себя ничего ей может они тут где есть надо ней для мы тебя их чем была сам чтоб без будто чего раз тоже себе под будет ж тогда кто этот того потому этого какой совсем ним здесь этом один почти мой тем чтобы нее сейчас были куда зачем всех никогда можно при наконец два об другой хоть после над больше тот через эти нас про всего них какая много разве три эту моя впрочем хорошо свою этой перед иногда лучше чуть том нельзя такой им более всегда конечно всю между')
    .split(/\s+/),
);

/** A light English stemmer (plural, -ing, -ed, -er): `blockers` and `blocked` meet at `block`. */
export function stem(w: string): string {
  let s = w;
  if (!/^[a-z0-9_]+$/.test(s)) return s.length > 5 ? s.slice(0, Math.max(5, s.length - 2)) : s; // Cyrillic: drop the ending
  if (s.length > 5 && s.endsWith('ing')) s = s.slice(0, -3);
  else if (s.length > 4 && s.endsWith('ied')) s = `${s.slice(0, -3)}y`;
  else if (s.length > 4 && s.endsWith('ed')) s = s.slice(0, -2);
  else if (s.length > 5 && s.endsWith('ers')) s = s.slice(0, -3);
  else if (s.length > 5 && s.endsWith('er')) s = s.slice(0, -2);
  else if (s.length > 4 && s.endsWith('es')) s = s.slice(0, -2);
  else if (s.length > 3 && s.endsWith('s') && !s.endsWith('ss')) s = s.slice(0, -1);
  if (s.length > 4 && s.endsWith('e')) s = s.slice(0, -1);
  return s;
}

/** Content words of a text, stemmed; stop words and one-letter words out. */
export function words(text: string): string[] {
  return (text.normalize('NFC').toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).filter((w) => w.length > 1 && !STOPWORDS.has(w)).map(stem);
}

export const DECISION_RE = /(?:^|[^\p{L}])(decided|decision|let'?s go with|let'?s do|agreed|we'?ll go with|going with|we keep|final call|решили|решено|договорились|остаёмся на|остаемся на)(?=$|[^\p{L}])/iu;
export const REQUEST_RE = /(?:^|[^\p{L}])(can you|could you|would you|please|can someone|anyone|let me know|review|approve|thoughts\??|need (?:someone|you) to|можешь|можете|сможешь|пожалуйста|посмотри|глянь)(?=$|[^\p{L}])/iu;

export const firstName = (name: string | undefined) => (name ?? '').trim().split(/\s+/)[0] || 'Someone';
export const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The sentence of `text` that shares most words with `q` (≥ 3-word sentences preferred), clipped — a citation's quote. */
export function bestSentence(text: string, q: readonly string[], n = 150): string {
  const all = sentences(text);
  const long = all.filter((x) => x.split(/\s+/).length >= 3);
  if (!long.length) return clip(plain(text), n);
  const qs = new Set(q);
  let best = long[0]!;
  let bestScore = -1;
  for (const s of long) {
    const score = words(s).filter((w) => qs.has(w)).length + (/\d/.test(s) ? 0.2 : 0);
    if (score > bestScore) {
      best = s;
      bestScore = score;
    }
  }
  return clip(best, n);
}
