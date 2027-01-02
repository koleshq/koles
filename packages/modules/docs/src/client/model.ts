/** Documents as the screens read them. */
import { useMemo } from 'react';
import { completeData, useEntities, type ClientEntity, type SnapshotDefaults } from '@koles/client';
import { DOC, type DocData } from '../shared.ts';

/** What a field an admin made non-public reads as (ADR 0018 §5). The text is never here: `serverOnly`. */
const DEFAULTS: SnapshotDefaults = { [DOC]: { private: false, createdBy: '', createdAt: '', editedBy: '', editedAt: '' } satisfies DocData };

export interface Doc extends DocData {
  id: string;
  title: string;
  /** 0 — the server has not made it yet: there is nothing to open. */
  version: number;
}
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters
export const docOf = (e: ClientEntity): Doc => ({ ...completeData<DocData>(e, DEFAULTS), id: e.id, title: e.title, version: e.version });

/** By name; the home screen orders them by the last edit itself. */
export function useDocs(): Doc[] {
  const all = useEntities(DOC);
  return useMemo(() => all.map(docOf).toSorted((a, b) => a.title.localeCompare(b.title)), [all]);
}

export const docPath = (id: string) => `d/${id}`;
export const openIdOf = (segments: readonly string[]) => (segments[0] === 'd' ? (segments[1] ?? null) : null);

const DAY = 86_400_000;
/** “14:05”, “Mar 3”, “Mar 3, 2025”. */
export function when(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  if (now.getTime() - d.getTime() < DAY && d.getDate() === now.getDate()) return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(d.getFullYear() !== now.getFullYear() && { year: 'numeric' }) });
}

/** “today at 14:05”, “on Mar 3 at 14:05”: a moment in the history, where there may be many a day. */
export function moment(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === now.toDateString() ? `today at ${time}` : `on ${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(d.getFullYear() !== now.getFullYear() && { year: 'numeric' }) })} at ${time}`;
}
