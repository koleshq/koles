/**
 * Where an AI answer comes from (ADR 0018 §4, D32): the source badge on every answer — the server picks the provider (without
 * a key there is none and nothing to badge), the client only shows which one answered; and the shared-context notice on every
 * answer shown to several people (ADR 0011 §3).
 */
import { Icon } from '../icons.tsx';

const LABEL: Record<string, string> = { fake: 'Test AI', anthropic: 'Anthropic' };

/** “Anthropic” (“Test AI” in the tests) after the AI icon; the model in the tooltip. */
export function AiSourceBadge({ source, model }: { source: string; model?: string }) {
  return (
    <span
      data-testid="ai-source"
      data-source={source}
      title={model ? `Answered by ${model}` : undefined}
      className="inline-flex shrink-0 items-center gap-1 rounded-full border border-copper-200 bg-copper-50 px-1.5 py-px text-[10.5px] font-medium whitespace-nowrap text-copper-700"
    >
      <Icon name="ai" size={11} /> {LABEL[source] ?? source}
    </span>
  );
}

/** ADR 0011 §3: the words of the notice, verbatim. */
export const SHARED_CONTEXT_NOTICE = 'visible to everyone · answers within shared access of channel members';

/** The notice under an answer everyone in the place sees. */
export function SharedContextNotice({ viewers }: { viewers?: number }) {
  return (
    <div data-testid="ai-shared-notice" title={viewers ? `Built from what all ${viewers} people here can see` : undefined} className="text-[11px] text-zinc-500">
      <Icon name="users" size={12} /> {SHARED_CONTEXT_NOTICE}
    </div>
  );
}
