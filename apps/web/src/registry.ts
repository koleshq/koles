/**
 * What this build of the web app is made of: the clients of its modules and more sections for the space's settings. The
 * shell imports it as `#registry` (package.json `imports`), so another build replaces this one file with a Vite alias
 * (`resolve.alias: { '#registry': … }`) and nothing here knows of it (ADR 0025).
 */
import type { ComponentType } from 'react';
import type { ClientModule } from '@koles/client';

export interface SettingsSection {
  id: string;
  /** Decides by `useMe()` whether there is anything to show. */
  View: ComponentType;
}

/** In the order of the rail. */
export const MODULES: Record<string, () => Promise<{ default: ClientModule }>> = {
  tasks: () => import('@koles/mod-tasks/client'),
  messenger: () => import('@koles/mod-messenger/client'),
  docs: () => import('@koles/mod-docs/client'),
};

export const SETTINGS_SECTIONS: readonly SettingsSection[] = [];
