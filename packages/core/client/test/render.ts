/**
 * Rendering a module's screens without a browser (K6): a real `SyncStore` seeded with snapshots, the module's location and
 * the account, rendered with `react-dom/server`. The test file mocks React's `useSyncExternalStore` so a server render reads
 * the store's snapshot (the client hook passes none for the server) — `server-react.ts`:
 *
 *   vi.mock('react', async (orig) => (await import('<…>/core/client/test/server-react.ts')).serverReact(await orig()));
 *
 * Effects do not run on the server: this proves what a screen DRAWS from a snapshot, which is where a missing key throws.
 */
import type { ComponentType, ReactNode } from 'react';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { KolesProvider, ModuleLocationProvider, SyncStore, type ClientEntity, type Me } from '../src/index.ts';

export const ME_ID = '00000000-0000-4000-8000-00000000a1e0';
export const OTHER_ID = '00000000-0000-4000-8000-0000000b0b00';

/** The account of the render: an owner of the team space `acme`, with one colleague. */
export function testMe(enabled: string[], commands: string[] = []): Me {
  return {
    account: { id: ME_ID, name: 'Alex', email: 'alex@acme.test', emailVerified: true, image: null, timeZone: 'UTC' },
    spaces: [],
    invites: [],
    domainSpaces: [],
    tenant: { id: '00000000-0000-4000-8000-0000000ac3e0', name: 'Acme', kind: 'team', slug: 'acme' },
    role: 'owner',
    members: [
      { id: ME_ID, name: 'Alex', email: 'alex@acme.test', role: 'owner', timeZone: 'UTC' },
      { id: OTHER_ID, name: 'Bob', email: 'bob@acme.test', role: 'member', timeZone: 'UTC' },
    ],
    enabled,
    installed: enabled.map((name) => ({ name, title: name })),
    commands: commands.map((name) => ({ name, module: name.split('.')[0]!, description: name, needsInput: true })),
  } as unknown as Me;
}

/** A store holding exactly these snapshots (as the server gave them). */
export function storeOf(entities: ClientEntity[]): SyncStore {
  const store = new SyncStore({ accountId: ME_ID, tenantId: '00000000-0000-4000-8000-0000000ac3e0', space: 'acme' });
  store.applyChanges(entities.length, entities.map((entity, i) => ({ seq: i + 1, op: 'upsert' as const, entity })));
  return store;
}

/** Render a module's element at `sub` (`t/GEN-1`, `today`…) of `/acme/m/<module>`. Throws what the render throws. */
export function renderAt(module: string, el: ReactNode, sub: string, store: SyncStore, me: Me): string {
  const base = `/acme/m/${module}`;
  const [pathname, searchStr = ''] = `${base}/${sub}`.split('?');
  const loc = { base, pathname: pathname!, searchStr: searchStr ? `?${searchStr}` : '', go: () => {} };
  const Provider = KolesProvider as ComponentType<{ store: SyncStore; me: Me; children?: ReactNode }>;
  return renderToString(createElement(Provider, { store, me }, createElement(ModuleLocationProvider, { value: loc }, el)));
}

/**
 * Each snapshot key removed in turn (K6: the server withholds a field the reader may not read — the key is absent): yields
 * the key and the entity without it. `id`, `type` and the rest of the envelope stay; only `data` loses keys.
 */
export function* withoutEachKey(e: ClientEntity): Generator<[string, ClientEntity]> {
  for (const k of Object.keys(e.data)) {
    const data = { ...e.data };
    delete data[k];
    yield [k, { ...e, data }];
  }
}

/** The snapshots with the one entity `id` replaced. */
export const replaced = (all: ClientEntity[], e: ClientEntity) => all.map((x) => (x.id === e.id ? e : x));
