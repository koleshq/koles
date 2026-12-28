/**
 * React for a server render of the client's screens (tests, K6): its `useSyncExternalStore` serves the client snapshot to a
 * server render too (the store's hooks pass none for the server). No import of React here — a test mocks React with it:
 *
 *   vi.mock('react', async (orig) => (await import('<…>/core/client/test/server-react.ts')).serverReact(await orig()));
 */
type ReactModule = typeof import('react');

export function serverReact(r: unknown): ReactModule {
  const react = r as ReactModule;
  const useSyncExternalStore: ReactModule['useSyncExternalStore'] = (subscribe, get, server) => react.useSyncExternalStore(subscribe, get, server ?? get);
  return { ...react, default: { ...react, useSyncExternalStore }, useSyncExternalStore } as ReactModule;
}
