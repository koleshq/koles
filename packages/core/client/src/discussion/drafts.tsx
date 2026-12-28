/**
 * Drafts of the composer (ADR 0018 §2 “черновики”): what is typed — and the quote — stays per discussion (and per thread)
 * across reloads. A draft lives on the device in the account × space's IndexedDB next to the sync cache
 * (`SyncStore.getLocal/setLocal`), so it goes with the cache on sign-out and never reaches the server. Files picked for a
 * message are not kept (a browser can not keep a picked file across a reload).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useStore } from '../react.tsx';
import type { QuoteRef } from './model.ts';

export interface Draft {
  text: string;
  quote?: QuoteRef | null;
}

const EMPTY: Draft = { text: '' };
export const draftKeyOf = (discussion: string, threadRootId?: string | null) => `draft:${discussion}${threadRootId ? `:thread:${threadRootId}` : ''}`;
const isEmpty = (d: Draft) => !d.text && !d.quote;

/**
 * The draft under `key`: read once from the device (after that the component owns it), written on every change; an empty
 * draft is forgotten. `loaded` turns true once the device answered — typing before that wins over the saved draft.
 */
export function useDraft(key: string): { draft: Draft; setDraft: (d: Draft | ((cur: Draft) => Draft)) => void; clear: () => void; loaded: boolean } {
  const store = useStore();
  const [st, setSt] = useState<{ key: string; draft: Draft; loaded: boolean }>({ key, draft: EMPTY, loaded: false });
  /** The key typed into since it was opened (its saved draft must not overwrite that). */
  const touched = useRef<string | null>(null);
  const latest = useRef<{ key: string; draft: Draft }>({ key, draft: EMPTY });

  useEffect(() => {
    let live = true;
    store
      .getLocal<Draft>(key)
      .catch(() => undefined)
      .then((d) => {
        if (!live) return;
        if (touched.current === key) {
          setSt((prev) => (prev.key === key ? { ...prev, loaded: true } : prev));
          return;
        }
        latest.current = { key, draft: d ?? EMPTY };
        setSt({ key, draft: d ?? EMPTY, loaded: true });
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [store, key]);

  const setDraft = useCallback(
    (d: Draft | ((cur: Draft) => Draft)) => {
      const base = latest.current.key === key ? latest.current.draft : EMPTY;
      const next = typeof d === 'function' ? d(base) : d;
      touched.current = key;
      latest.current = { key, draft: next };
      setSt((prev) => ({ key, draft: next, loaded: prev.key === key && prev.loaded }));
      void store.setLocal(key, isEmpty(next) ? undefined : next).catch(() => undefined);
    },
    [store, key],
  );
  const clear = useCallback(() => setDraft(EMPTY), [setDraft]);
  const mine = st.key === key;
  return { draft: mine ? st.draft : EMPTY, setDraft, clear, loaded: mine && st.loaded };
}
