/**
 * Search (MB1; prototype `mobile/MobileApp.tsx:614` — behaviour): one field over the space — the members by name (their
 * profile), and the server's search (`GET /v1/search`, ADR 0016 §2: every entity the person may read) grouped by module;
 * the words of the query are marked in each title and snippet, and a long snippet starts near its first match. A result
 * opens on the stack (a task, a channel's message, a decision — where its module shows it). Before a query: the palette's
 * recent items. The phone's Search tab; on the desktop the same screen at `/search`.
 */
import { useEffect, useMemo, useState } from 'react';
import { aroundMatch, highlightParts, loadRecent, pushRecent, useMe, useSlots, useStore, type SearchHit } from '@koles/client';
import { useShell } from '../shell.tsx';
import { personPath } from '../person.tsx';
import { RailIcon } from '../ui.tsx';
import { Eyebrow, MobileHeader, useOpenAddress } from './stack.tsx';

const MIN_CHARS = 2;
/** The core's own types, by what a person calls them. */
const CORE_GROUPS: Record<string, string> = { 'core.message': 'Messages', 'core.discussion': 'Discussions', 'core.file': 'Files', 'core.inbox_item': 'Inbox' };
/** A snippet that only repeats the title (a message's text is both) is not shown. */
const flat = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const repeats = (title: string, snippet: string) => flat(title).startsWith(flat(snippet));
const DEBOUNCE_MS = 200;
const LIMIT = 30;

/** Text with the query's words marked. */
export function Highlight({ text, q }: { text: string; q: string }) {
  return (
    <>
      {highlightParts(text, q).map((p, i) =>
        p.hit ? (
          <mark key={i} className="bg-transparent font-semibold text-fg underline decoration-accent decoration-2 underline-offset-2" data-testid="search-mark">
            {p.text}
          </mark>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
    </>
  );
}

export function MobileSearch() {
  const store = useStore();
  const me = useMe();
  const { base } = useShell();
  const { modules, open } = useSlots();
  const go = useOpenAddress(base);
  const [query, setQuery] = useState('');
  const q = query.trim();
  const [hits, setHits] = useState<{ q: string; results: SearchHit[] } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    if (q.length < MIN_CHARS) return undefined;
    const ctl = new AbortController();
    const t = setTimeout(() => {
      setBusy(q);
      setFailed(null);
      store
        .http<{ results: SearchHit[] }>('GET', `/v1/search?q=${encodeURIComponent(q)}&limit=${LIMIT}`, undefined, { signal: ctl.signal })
        .then((r) => setHits({ q, results: r.results }))
        .catch(() => !ctl.signal.aborted && setFailed(q))
        .finally(() => setBusy((b) => (b === q ? null : b)));
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [q, store]);

  const lower = q.toLowerCase();
  const people = useMemo(() => (q ? me.members.filter((m) => m.id !== me.account.id && (m.name || m.email).toLowerCase().includes(lower)) : []), [q, lower, me.members, me.account.id]);
  const current = useMemo(() => (hits && hits.q === q && q.length >= MIN_CHARS ? hits.results : []), [hits, q]);
  const groups = useMemo(() => {
    const titles = Object.fromEntries(modules.map((m) => [m.name, m.title]));
    const by = new Map<string, SearchHit[]>();
    for (const h of current) {
      const g = titles[h.module] ?? CORE_GROUPS[h.type] ?? (h.module === 'core' ? 'Other' : h.module);
      by.set(g, [...(by.get(g) ?? []), h]);
    }
    return [...by];
  }, [current, modules]);
  // the palette's recent objects (the same list: a hit opened here joins it)
  const recent = useMemo(() => (q ? [] : loadRecent(me.account.id, me.tenant.id).flatMap((r) => (r.kind === 'entity' ? [r] : []))), [q, me.account.id, me.tenant.id]);
  const openHit = (h: SearchHit) => {
    pushRecent(me.account.id, me.tenant.id, { kind: 'entity', id: h.id, module: h.module, type: h.type, title: h.title });
    open(h.id);
  };
  const none = q.length >= MIN_CHARS && busy !== q && hits?.q === q && !current.length && !people.length;

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="mobile-search">
      <MobileHeader title="Search" />
      <div className="px-4 pb-2">
        <label className="flex h-11 items-center gap-2.5 rounded-lg border border-line-strong bg-elevated px-3 focus-within:border-accent">
          <span className="shrink-0 text-muted">{RailIcon.search(17)}</span>
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search messages, tasks, people"
            aria-label="Search"
            type="text"
            inputMode="search"
            enterKeyHint="search"
            className="min-w-0 flex-1 bg-transparent text-[16px] outline-none placeholder:text-muted"
            data-testid="mobile-search-input"
          />
          {query && (
            <button type="button" onClick={() => setQuery('')} className="-mr-1 flex h-8 w-8 items-center justify-center rounded text-muted active:bg-hover" aria-label="Clear" data-testid="mobile-search-clear">
              {RailIcon.close(15)}
            </button>
          )}
        </label>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto pb-6" data-testid="mobile-search-results" aria-busy={busy === q || undefined}>
        {!q && recent.length > 0 && <Eyebrow>Recent</Eyebrow>}
        {!q &&
          recent.map((r) => (
            <button key={r.id} type="button" onClick={() => open(r.id)} className="flex h-12 w-full items-center gap-3 px-4 text-left active:bg-hover" data-testid="mobile-search-recent">
              <span className="min-w-0 flex-1 truncate border-b border-line py-3.5 text-[15px]">{r.title}</span>
            </button>
          ))}
        {!q && !recent.length && <p className="px-4 py-6 text-[13.5px] text-muted">Find a message, a task, a decision or a person in this space.</p>}
        {q.length > 0 && q.length < MIN_CHARS && !people.length && <p className="px-4 py-6 text-[13.5px] text-muted">Type one more letter.</p>}
        {none && (
          <p className="px-4 py-6 text-[13.5px] text-muted" data-testid="mobile-search-none">
            Nothing found for “{q}”.
          </p>
        )}
        {failed === q && (
          <p className="px-4 py-3 text-[13px] text-muted" data-testid="mobile-search-offline">
            Search needs the connection — people above are from this device.
          </p>
        )}
        {people.length > 0 && <Eyebrow count={people.length}>People</Eyebrow>}
        {people.map((p) => (
          <button key={p.id} type="button" onClick={() => go(personPath(p.id))} className="flex h-12 w-full items-center gap-3 px-4 text-left active:bg-hover" data-testid="mobile-search-person">
            <span className="flex min-w-0 flex-1 items-baseline gap-2 border-b border-line py-3.5">
              <span className="truncate text-[15px]">
                <Highlight text={p.name || p.email} q={q} />
              </span>
              <span className="ml-auto shrink-0 text-[12.5px] text-muted">{p.role}</span>
            </span>
          </button>
        ))}
        {groups.map(([title, list]) => (
          <section key={title} data-testid="mobile-search-group" data-group={title}>
            <Eyebrow count={list.length}>{title}</Eyebrow>
            {list.map((h) => (
              <button key={h.id} type="button" onClick={() => openHit(h)} className="flex w-full px-4 pt-2.5 text-left active:bg-hover" data-testid="mobile-search-hit" data-id={h.id} data-type={h.type}>
                <span className="min-w-0 flex-1 border-b border-line pb-2.5">
                  <span className="block truncate text-[15px] font-medium">
                    <Highlight text={h.title || 'Untitled'} q={q} />
                  </span>
                  {h.snippet && !repeats(h.title, h.snippet) && (
                    <span className="mt-0.5 line-clamp-2 block text-[13.5px] leading-[1.4] text-muted">
                      <Highlight text={aroundMatch(h.snippet, q)} q={q} />
                    </span>
                  )}
                </span>
              </button>
            ))}
          </section>
        ))}
      </div>
    </div>
  );
}
