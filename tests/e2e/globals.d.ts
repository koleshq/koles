/**
 * Dev-build test hooks the web shell puts on `window` (`apps/web/src/shell.tsx` declares the same for the app); the e2e
 * specs read them inside `page.evaluate`.
 */
import type { chunk, ModulePath, SyncStore, UndoToastApi, Workspace } from '../../packages/core/client/src/index.ts';

declare global {
  interface Window {
    __koles?: { store: SyncStore; drop: () => void };
    /** The module screen's `useModulePath()`. */
    __kolesModulePath?: ModulePath;
    /** The shared undo toast as a module sees it (`useUndoToast()`), and `chunk`. */
    __kolesUndo?: { toast: UndoToastApi | null; chunk: typeof chunk };
    /** The workspace of the open space: panes, tabs, layouts (`apps/web/src/workspace.tsx`). */
    __kolesWorkspace?: Workspace;
    /** Theme, density, the sidebar switch and the `?` window of the shell (`apps/web/src/theme.tsx`). */
    __kolesUi?: { prefs: { theme: 'light' | 'dark'; density: 'compact' | 'comfortable'; sidebar: boolean }; setTheme(t: 'light' | 'dark'): void; setDensity(d: 'compact' | 'comfortable'): void; toggleSidebar(): void };
    /** The shortcut registry the `?` window lists (`apps/web/src/shortcuts-dialog.tsx`). */
    __kolesShortcuts?: { list(): unknown[] };
  }
}
