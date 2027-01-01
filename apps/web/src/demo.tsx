/**
 * The public demo (KOLES_DEMO=1, ADR 0029): its door instead of the sign-in, and the strip that says on every screen whose data
 * this is not. Both exist only when the server says it is a demo.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { enterDemo, spacePath, useMe, type DemoInfo } from '@koles/client';
import { nextText, resetText } from './demo-text.ts';
import { Card, primaryCls } from './login.tsx';

/** Now, for texts that count minutes. */
function useMinute(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

export function DemoDoor({ demo }: { demo: DemoInfo }) {
  const nav = useNavigate();
  const now = useMinute();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const enter = async () => {
    setBusy(true);
    setError(null);
    try {
      await nav({ href: spacePath(await enterDemo()) });
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <Card title="Try Koles" subtitle="A workspace of your own with a small company inside: chats, tasks and a plan. No sign-up, no email.">
      <button type="button" autoFocus className={primaryCls} disabled={busy} onClick={() => void enter()} data-testid="demo-enter">
        {busy ? 'Opening your workspace…' : 'Enter demo'}
      </button>
      {error && (
        <p className="mt-3 text-sm text-red-600" role="alert" data-testid="demo-error">
          {error}
        </p>
      )}
      <ul className="mt-5 list-disc space-y-1 pl-4 text-[13px] text-zinc-500" data-testid="demo-terms">
        <li>The workspace is yours alone: it opens in this browser only, on this network, and nobody can be invited. Still, keep real data out of it.</li>
        <li>It closes after an hour without you, or four hours after you enter.</li>
        <li>
          Demo {resetText(demo)}: {nextText(demo, now)}, sometimes sooner.
        </li>
        <li>Files, email, webhooks, API tokens, import, export and AI are switched off.</li>
      </ul>
    </Card>
  );
}

/** Around a screen that a demo does not have. */
export function OffInDemo({ children }: { children: ReactNode }) {
  if (!useMe().demo) return children;
  return (
    <p className="p-6 text-sm text-muted" data-testid="demo-off">
      This is switched off in the demo.
    </p>
  );
}

export function DemoBanner() {
  const { demo } = useMe();
  return demo ? <Strip demo={demo} /> : null;
}

function Strip({ demo }: { demo: DemoInfo }) {
  const now = useMinute();
  return (
    <div className="flex shrink-0 items-center gap-2 bg-amber-100 px-3 py-1.5 text-[12.5px] text-amber-900" role="status" data-testid="demo-banner">
      <span className="min-w-0 flex-1 truncate">
        <b className="font-semibold">Demo</b> — {resetText(demo)}
        <span className="opacity-80"> · {nextText(demo, now)}</span>
      </span>
      <a href="https://github.com/koleshq/koles" target="_blank" rel="noopener" className="shrink-0 font-medium underline underline-offset-2" data-testid="demo-get">
        Get Koles
      </a>
    </div>
  );
}
