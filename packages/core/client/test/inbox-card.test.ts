/**
 * The card of an inbox item's subject under its row (`InboxSection.cardKinds` + the `cards` slot) — drawn only for an
 * open or later item of a kind its module lists, when the subject is in the store and a module draws its type (inside the
 * slot's `SlotBoundary`). Where it is used — the shell's inbox (desktop and phone).
 */
import { createElement, type ComponentType, type ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { InboxCard, KolesProvider, SlotsProvider, defineClientModule, type ClientEntity, type ClientModule, type InboxEntity, type InboxItemData, type Me, type SyncStore } from '../src/index.ts';
import { cardKindsOf, INBOX_TYPE } from '../src/inbox-model.ts';
import { ME_ID, storeOf, testMe } from './render.ts';

vi.mock('react', async (orig) => (await import('./server-react.ts')).serverReact(await orig()));

const subject: ClientEntity = { id: 's1', type: 'probe.request', module: 'probe', title: 'A request', state: 'open', version: 1, data: {} };
const item = (kind: string, state: InboxItemData['state'] = 'open'): InboxEntity => {
  const data: InboxEntity['data'] = { recipientId: ME_ID, kind, group: 'probe', section: 'people', subjectId: 's1', subjectType: 'probe.request', openId: 's1', context: '', actorId: null, title: 't', preview: null, state, laterUntil: null, count: 1, createdAt: '', updatedAt: '', stateAt: '' };
  return {
    id: `i-${kind}-${state}`,
    type: INBOX_TYPE,
    module: 'core',
    title: 't',
    state: 'open',
    version: 1,
    data,
  };
};

function Card({ id }: { id: string }) {
  return createElement('button', { 'data-testid': 'probe-card' }, `Approve ${id}`);
}
const probe = (card: ComponentType<{ id: string }>): ClientModule =>
  defineClientModule({
    name: 'probe',
    title: 'Probe',
    icon: 'info',
    View: () => null,
    predictors: {},
    slots: { inboxSections: [{ id: 'people', title: 'People', kinds: ['probe.approval', 'probe.note'], cardKinds: ['probe.approval'] }], cards: { 'probe.request': card } },
  });

const render = (el: ReactNode, store: SyncStore, me: Me) =>
  renderToString(createElement(KolesProvider as ComponentType<{ store: SyncStore; me: Me; children?: ReactNode }>, { store, me }, createElement(SlotsProvider as ComponentType<{ modules: readonly ClientModule[]; children?: ReactNode }>, { modules: [probe(Card)] }, el)));

describe('InboxCard', () => {
  const me = testMe(['probe']);
  it('the kinds whose rows draw a card: what the sections list', () => {
    expect([...cardKindsOf([{ section: { id: 'people', title: 'People', kinds: [], cardKinds: ['a', 'b'] } }, { section: { id: 'x', title: 'X', kinds: [] } }])]).toEqual(['a', 'b']);
  });

  it('an open or later item of a listed kind draws its subject’s card; a handled one, another kind, a subject not in the store — nothing', () => {
    const store = storeOf([subject]);
    expect(render(createElement(InboxCard, { item: item('probe.approval') }), store, me)).toContain('data-testid="probe-card"');
    expect(render(createElement(InboxCard, { item: item('probe.approval', 'later') }), store, me)).toContain('data-testid="inbox-row-card"');
    expect(render(createElement(InboxCard, { item: item('probe.approval', 'done') }), store, me)).toBe('');
    expect(render(createElement(InboxCard, { item: item('probe.note') }), store, me)).toBe('');
    expect(render(createElement(InboxCard, { item: item('probe.approval') }), storeOf([]), me)).toBe('');
  });
});
