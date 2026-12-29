/**
 * Citations of an AI answer (ADR 0018 §4): `[n]` in the text and a numbered list under it; a click opens the source through
 * the shell's `openEntity` (the slots host: an object opens where its module shows it). A place that shows messages itself
 * (a discussion screen) passes `onOpen` to jump to the cited message instead.
 */
import { Fragment, type ReactNode } from 'react';
import { Icon, type IconName } from '../icons.tsx';
import { useSlots } from '../slots.ts';
import type { AiAnswer, AiCitation } from '../ai.tsx';
import { AiSourceBadge, SharedContextNotice } from './source-badge.tsx';

export type OpenCitation = (c: AiCitation) => void;

/** The default: open the cited object (for a message — its object or discussion) where its module shows it. */
export function useOpenCitation(onOpen?: OpenCitation): OpenCitation {
  const slots = useSlots();
  return onOpen ?? ((c) => slots.open(c.entityId));
}

const ICON: Record<string, IconName> = { 'core.message': 'chat', 'core.file': 'file', 'core.discussion': 'chat' };
const iconOf = (type: string): IconName => ICON[type] ?? (type.endsWith('.task') ? 'tasks' : 'diamond');

/** The numbered sources; each one a button that opens it. */
export function Citations({ citations, onOpen }: { citations: readonly AiCitation[]; onOpen?: OpenCitation }) {
  const open = useOpenCitation(onOpen);
  if (!citations.length) return null;
  return (
    <ol data-testid="ai-citations" className="mt-2 space-y-1">
      {citations.map((c, i) => (
        <li key={`${c.entityId}:${c.messageId ?? ''}`}>
          <button
            type="button"
            data-testid="ai-citation"
            data-entity={c.entityId}
            data-message={c.messageId}
            onClick={() => open(c)}
            className="flex w-full items-baseline gap-1.5 rounded px-1.5 py-1 text-left text-[12px] hover:bg-copper-50 focus-visible:bg-copper-50 focus-visible:outline-none"
          >
            <span className="shrink-0 font-mono text-[11px] text-copper-600">[{i + 1}]</span>
            <Icon name={iconOf(c.type)} size={13} className="translate-y-[2px] text-zinc-500" />
            <span className="min-w-0 flex-1">
              <span className="font-medium text-zinc-800">{c.title}</span>
              {c.quote && <span className="text-zinc-500"> — “{c.quote}”</span>}
            </span>
          </button>
        </li>
      ))}
    </ol>
  );
}

/** `**bold**` of an answer line; everything else as plain text (never HTML). */
function inline(text: string, key: string): ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*)/g).map((part, i) =>
    part.startsWith('**') && part.endsWith('**') && part.length > 4 ? (
      <strong key={`${key}-${i}`}>{part.slice(2, -2)}</strong>
    ) : (
      <Fragment key={`${key}-${i}`}>{part}</Fragment>
    ),
  );
}

/** The answer text with its `[n]` markers as buttons that open citation n. */
export function AnswerText({ text, citations, onOpen }: { text: string; citations: readonly AiCitation[]; onOpen?: OpenCitation }) {
  const open = useOpenCitation(onOpen);
  const parts = text.split(/(\[\d+\])/g);
  return (
    <div data-testid="ai-answer-text" className="text-[13px] leading-relaxed whitespace-pre-wrap text-zinc-800">
      {parts.map((p, i) => {
        const m = /^\[(\d+)\]$/.exec(p);
        const c = m ? citations[Number(m[1]) - 1] : undefined;
        if (!m) return <Fragment key={i}>{inline(p, String(i))}</Fragment>;
        if (!c) return null;
        return (
          <button
            key={i}
            type="button"
            data-testid="ai-citation-marker"
            aria-label={`Source ${m[1]}: ${c.title}`}
            onClick={() => open(c)}
            className="mx-px rounded px-0.5 align-super font-mono text-[10px] text-copper-600 hover:bg-copper-100"
          >
            [{m[1]}]
          </button>
        );
      })}
    </div>
  );
}

/** A whole answer: the source badge, the shared notice when everyone here sees it, the text and its sources. */
export function AiAnswerView({ answer, onOpen }: { answer: Pick<AiAnswer, 'answer' | 'citations' | 'found' | 'source' | 'model' | 'shared' | 'viewers'>; onOpen?: OpenCitation }) {
  return (
    <div data-testid="ai-answer" data-found={answer.found} data-shared={answer.shared}>
      <div className="mb-1 flex items-center gap-2">
        <AiSourceBadge source={answer.source} model={answer.model} />
        {answer.shared && <SharedContextNotice viewers={answer.viewers} />}
      </div>
      <AnswerText text={answer.answer} citations={answer.citations} onOpen={onOpen} />
      <Citations citations={answer.citations} onOpen={onOpen} />
    </div>
  );
}
