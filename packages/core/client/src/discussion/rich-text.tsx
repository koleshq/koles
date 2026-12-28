/**
 * RichText — the markup of a message body (ADR 0018 §2), as the prototype writes it: **bold**, _italic_ / *italic*,
 * ~~strike~~, `code`, ```code blocks```, [links](https://…) and bare URLs, `- ` / `1. ` lists, `> ` quotes; `@Name` of a
 * mentioned person; text the modules' `linkify` slot resolves (`WEB-12` → the task).
 *
 * Safety: the body is parsed into a tree and rendered as React elements — never as HTML, so markup in a message can not
 * inject elements or attributes; a link is drawn only for http(s)/mailto and same-site paths (`javascript:` and friends
 * stay text).
 */
import { Fragment, type MouseEvent, type ReactNode } from 'react';
import { linkifyText, useLinkifyContext, useSlots, type CollectedSlots, type LinkifyContext, type PersonLinks } from '../slots.ts';
import type { Person } from './model.ts';

export type Inline =
  | { t: 'text'; v: string }
  | { t: 'b' | 'i' | 's'; c: Inline[] }
  | { t: 'code'; v: string }
  | { t: 'link'; href: string; c: Inline[] }
  | { t: 'mention'; id: string; v: string }
  | { t: 'entity'; id: string; v: string; module: string };

export type Block = { t: 'p'; c: Inline[] } | { t: 'gap' } | { t: 'ul'; items: Inline[][] } | { t: 'ol'; start: number; items: Inline[][] } | { t: 'quote'; blocks: Block[] } | { t: 'pre'; v: string };

export interface ParseOptions {
  /** The people this message mentions (ids ∩ members, with names): their `@Name` is drawn as a mention. */
  mentions?: readonly Person[];
  /** Text → plain strings and object links (the `linkify` slot); absent — no object links. */
  linkify?: (text: string) => ReturnType<typeof linkifyText>;
}

/** The sign-in screen takes an address and a code from its link: a message must not lead a reader into someone else's account. */
function opensSignIn(path: string): boolean {
  try {
    return /^\/+login(?:\/|$)/i.test(decodeURIComponent(new URL(path, 'http://koles.invalid').pathname));
  } catch {
    return true; // not an address a browser reads the way we do
  }
}

/** An address a link may point to, or null: http(s), mailto, or a path of this site (`/acme/m/tasks/…`). */
export function safeHref(url: string): string | null {
  if (/^\/(?![/\\])/.test(url)) return /[\s<>"]/.test(url) || opensSignIn(url) ? null : url;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:' ? u.href : null;
  } catch {
    return null;
  }
}

const TOKEN = new RegExp(
  [
    '`([^`\\n]+)`', // 1 code
    '\\[([^\\]\\n]+)\\]\\(([^)\\s]+)\\)', // 2 label, 3 url
    '(https?:\\/\\/[^\\s<>]+)', // 4 bare url
    '\\*\\*([^\\n]+?)\\*\\*', // 5 bold
    '~~([^~\\n]+)~~', // 6 strike
    '(?<![\\w*])\\*([^*\\s](?:[^*\\n]*[^*\\s])?)\\*(?![\\w*])', // 7 italic
    '(?<![\\w_])_([^_\\s](?:[^_\\n]*[^_\\s])?)_(?![\\w_])', // 8 italic
  ].join('|'),
  'g',
);
const MAX_DEPTH = 4;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Plain text: mentions of the listed people, then the `linkify` slot. */
function leaf(text: string, o: ParseOptions): Inline[] {
  const out: Inline[] = [];
  const people = (o.mentions ?? []).filter((p) => p.name).toSorted((a, b) => b.name.length - a.name.length);
  const push = (s: string) => {
    if (!s) return;
    for (const part of o.linkify ? o.linkify(s) : [s]) {
      if (typeof part === 'string') {
        const last = out.at(-1);
        if (last?.t === 'text') last.v += part;
        else if (part) out.push({ t: 'text', v: part });
      } else out.push({ t: 'entity', id: part.id, v: part.text, module: part.module });
    }
  };
  if (!people.length) {
    push(text);
    return out;
  }
  const re = new RegExp(`(^|[^\\w@])@(${people.map((p) => escapeRe(p.name)).join('|')})(?![\\w])`, 'gu');
  let pos = 0;
  for (const m of text.matchAll(re)) {
    const at = m.index + m[1]!.length;
    push(text.slice(pos, at));
    const p = people.find((x) => x.name === m[2])!;
    out.push({ t: 'mention', id: p.id, v: `@${p.name}` });
    pos = at + 1 + m[2]!.length;
  }
  push(text.slice(pos));
  return out;
}

/** One line (or a list item) of text → inline nodes. */
export function parseInline(text: string, o: ParseOptions = {}, depth = 0): Inline[] {
  if (depth >= MAX_DEPTH) return leaf(text, o);
  const out: Inline[] = [];
  let pos = 0;
  for (const m of text.matchAll(TOKEN)) {
    const at = m.index;
    if (at < pos) continue;
    out.push(...leaf(text.slice(pos, at), o));
    pos = at + m[0].length;
    const inner = (s: string) => parseInline(s, o, depth + 1);
    if (m[1] !== undefined) out.push({ t: 'code', v: m[1] });
    else if (m[2] !== undefined) {
      const href = safeHref(m[3]!);
      if (href) out.push({ t: 'link', href, c: inner(m[2]) });
      else out.push({ t: 'text', v: m[0] }); // not a safe address: the markup stays as typed
    } else if (m[4] !== undefined) {
      const url = m[4].replace(/[.,;:!?)\]'"]+$/, '');
      pos = at + url.length; // trailing punctuation goes back to the text
      const href = safeHref(url);
      out.push(href ? { t: 'link', href, c: [{ t: 'text', v: url }] } : { t: 'text', v: url });
    } else if (m[5] !== undefined) out.push({ t: 'b', c: inner(m[5]) });
    else if (m[6] !== undefined) out.push({ t: 's', c: inner(m[6]) });
    else out.push({ t: 'i', c: inner((m[7] ?? m[8])!) });
  }
  out.push(...leaf(text.slice(pos), o));
  return out;
}

/** A body → blocks: code fences, quotes (nested once), lists, paragraphs, gaps for empty lines. */
export function parseBlocks(text: string, o: ParseOptions = {}, depth = 0): Block[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out: Block[] = [];
  for (let i = 0; i < lines.length; ) {
    const line = lines[i]!;
    if (line.startsWith('```')) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.startsWith('```')) body.push(lines[i++]!);
      i++; // the closing fence (or the end)
      out.push({ t: 'pre', v: body.join('\n') });
      continue;
    }
    if (line.startsWith('>') && depth < 2) {
      const inner: string[] = [];
      while (i < lines.length && lines[i]!.startsWith('>')) inner.push(lines[i++]!.replace(/^> ?/, ''));
      out.push({ t: 'quote', blocks: parseBlocks(inner.join('\n'), o, depth + 1) });
      continue;
    }
    const bullet = /^\s*[-*•]\s+(.*)$/;
    if (bullet.test(line)) {
      const items: Inline[][] = [];
      while (i < lines.length && bullet.test(lines[i]!)) items.push(parseInline(bullet.exec(lines[i++]!)![1]!, o));
      out.push({ t: 'ul', items });
      continue;
    }
    const numbered = /^\s*(\d{1,4})[.)]\s+(.*)$/;
    if (numbered.test(line)) {
      const start = Number(numbered.exec(line)![1]);
      const items: Inline[][] = [];
      while (i < lines.length && numbered.test(lines[i]!)) items.push(parseInline(numbered.exec(lines[i++]!)![2]!, o));
      out.push({ t: 'ol', start, items });
      continue;
    }
    i++;
    if (!line.trim()) {
      if (out.length && out.at(-1)!.t !== 'gap') out.push({ t: 'gap' });
      continue;
    }
    out.push({ t: 'p', c: parseInline(line, o) });
  }
  while (out.at(-1)?.t === 'gap') out.pop();
  return out;
}

/** The objects a body links to through `linkify` (for the `cards` slot), in order, each once. */
export function linkedEntities(blocks: readonly Block[]): Array<{ id: string; module: string }> {
  const out: Array<{ id: string; module: string }> = [];
  const walk = (xs: readonly Inline[]) => {
    for (const x of xs) {
      if (x.t === 'entity' && !out.some((y) => y.id === x.id)) out.push({ id: x.id, module: x.module });
      else if (x.t === 'b' || x.t === 'i' || x.t === 's' || x.t === 'link') walk(x.c);
    }
  };
  for (const b of blocks) {
    if (b.t === 'p') walk(b.c);
    else if (b.t === 'ul' || b.t === 'ol') b.items.forEach(walk);
    else if (b.t === 'quote') for (const x of linkedEntities(b.blocks)) if (!out.some((y) => y.id === x.id)) out.push(x);
  }
  return out;
}

/** Parse options for a message: its mentions and the enabled modules' `linkify` rules over the store. */
export function parseOptions(mentions: readonly Person[], rules: CollectedSlots['linkify'], ctx: LinkifyContext): ParseOptions {
  return { mentions, linkify: rules.length ? (s) => linkifyText(s, rules, ctx) : undefined };
}

/* ------------------------------------------------------------------ rendering */

interface RenderCtx {
  selfId?: string;
  open: (id: string) => void;
  href: (id: string) => string | undefined;
  /** A mention links to the person's profile (W2) when the shell gives one. */
  person?: PersonLinks;
  onQuoteClick?: () => void;
}

const plainClick = (e: MouseEvent) => e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;

function renderInline(xs: readonly Inline[], r: RenderCtx): ReactNode {
  return xs.map((x, i) => {
    switch (x.t) {
      case 'text':
        return <Fragment key={i}>{x.v}</Fragment>;
      case 'b':
        return (
          <strong key={i} className="font-semibold">
            {renderInline(x.c, r)}
          </strong>
        );
      case 'i':
        return <em key={i}>{renderInline(x.c, r)}</em>;
      case 's':
        return <s key={i}>{renderInline(x.c, r)}</s>;
      case 'code':
        return (
          <code key={i} className="rounded bg-zinc-100 px-1 py-px font-mono text-[0.88em] text-zinc-800">
            {x.v}
          </code>
        );
      case 'link':
        return (
          <a key={i} href={x.href} target={x.href.startsWith('/') ? undefined : '_blank'} rel="noopener noreferrer nofollow" className="break-all text-indigo-700 hover:underline">
            {renderInline(x.c, r)}
          </a>
        );
      case 'mention': {
        const cls = `rounded px-0.5 font-medium ${x.id === r.selfId ? 'bg-amber-100 text-amber-900' : 'text-indigo-700'}`;
        const person = r.person;
        const to = person?.href(x.id);
        if (!person || !to)
          return (
            <span key={i} data-mention={x.id} className={cls}>
              {x.v}
            </span>
          );
        return (
          <a
            key={i}
            href={to}
            data-mention={x.id}
            className={`${cls} hover:underline`}
            onClick={(e) => {
              if (!plainClick(e)) return; // ⌘-click: the browser opens the address
              e.preventDefault();
              e.stopPropagation();
              person.open(x.id);
            }}
          >
            {x.v}
          </a>
        );
      }
      case 'entity':
        return (
          <a
            key={i}
            href={r.href(x.id) ?? '#'}
            data-entity={x.id}
            className="font-medium text-indigo-700 hover:underline"
            onClick={(e) => {
              if (!plainClick(e) && r.href(x.id)) return; // ⌘-click: the browser opens the address
              e.preventDefault();
              e.stopPropagation();
              r.open(x.id);
            }}
          >
            {x.v}
          </a>
        );
    }
    return null;
  });
}

function renderBlocks(bs: readonly Block[], r: RenderCtx): ReactNode {
  return bs.map((b, i) => {
    switch (b.t) {
      case 'p':
        return <div key={i}>{renderInline(b.c, r)}</div>;
      case 'gap':
        return <div key={i} className="h-2" />;
      case 'ul':
        return (
          <ul key={i} className="list-disc pl-5">
            {b.items.map((it, j) => (
              <li key={j}>{renderInline(it, r)}</li>
            ))}
          </ul>
        );
      case 'ol':
        return (
          <ol key={i} start={b.start} className="list-decimal pl-5">
            {b.items.map((it, j) => (
              <li key={j}>{renderInline(it, r)}</li>
            ))}
          </ol>
        );
      case 'pre':
        return (
          <pre key={i} className="my-1 overflow-x-auto rounded bg-zinc-100 p-2 font-mono text-[12px] whitespace-pre text-zinc-800">
            {b.v}
          </pre>
        );
      case 'quote':
        return r.onQuoteClick ? (
          <button
            key={i}
            type="button"
            data-testid="message-quote"
            onClick={r.onQuoteClick}
            title="Show the original"
            className="my-0.5 block w-full max-w-xl rounded-r border-l-2 border-indigo-300 bg-indigo-50/60 py-0.5 pl-2 text-left text-zinc-600 hover:bg-indigo-50"
          >
            {renderBlocks(b.blocks, { ...r, onQuoteClick: undefined })}
          </button>
        ) : (
          <blockquote key={i} data-testid="message-quote" className="my-0.5 max-w-xl rounded-r border-l-2 border-zinc-300 bg-zinc-50 py-0.5 pl-2 text-zinc-600">
            {renderBlocks(b.blocks, r)}
          </blockquote>
        );
    }
    return null;
  });
}

/** Draw parsed blocks (a message that already parsed its body — for its cards — passes them here). */
export function RichBlocks({ blocks, selfId, onQuoteClick, className = '' }: { blocks: readonly Block[]; selfId?: string; onQuoteClick?: () => void; className?: string }) {
  const host = useSlots();
  return <div className={`break-words ${className}`}>{renderBlocks(blocks, { selfId, open: host.open, href: host.href, person: host.person, onQuoteClick })}</div>;
}

/** A body drawn with its mentions and the enabled modules' `linkify` links. */
export function RichText({ text, mentions = [], selfId, className }: { text: string; mentions?: readonly Person[]; selfId?: string; className?: string }) {
  const host = useSlots();
  const ctx = useLinkifyContext();
  const blocks = parseBlocks(text, parseOptions(mentions, host.slots.linkify, ctx));
  return <RichBlocks blocks={blocks} selfId={selfId} className={className} />;
}
