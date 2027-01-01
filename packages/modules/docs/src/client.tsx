/**
 * docs — browser side (loaded only when the module is enabled): the list, the sidebar, the palette and the screen of a document.
 * The editor itself — TipTap, ProseMirror and Yjs (ADR 0030) — is a chunk of its own, loaded with the first document opened.
 */
import { defineClientModule, type SyncStore } from '@koles/client';
import { DocsApp } from './client/app.tsx';
import { DocsHome } from './client/home.tsx';
import { openIdOf } from './client/model.ts';
import { openEntity, palette } from './client/palette.ts';
import { predictors } from './client/predictors.ts';
import { useDocsSidebar } from './client/sidebar.tsx';

function tabTitle(segments: readonly string[], store: SyncStore) {
  const id = openIdOf(segments);
  const e = id ? store.visible().get(id) : undefined;
  return e ? { title: e.title, icon: 'fileText' as const } : null;
}

export default defineClientModule({
  name: 'docs',
  title: 'Docs',
  icon: 'fileText',
  View: DocsApp,
  predictors,
  palette,
  openEntity,
  useSidebar: useDocsSidebar,
  tabTitle,
  slots: { mobile: { tab: { title: 'Docs', icon: 'fileText', View: DocsHome, order: 30 } } },
});
