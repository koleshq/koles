/**
 * The profile menu behind the avatar at the bottom of the rail (W2, prototype `Rail.tsx` profile popover): who
 * you are here, your profile, theme and density (per account × device, `theme.tsx`), the `?` window, reset layout, Space
 * settings (I1: with the count of join requests waiting), the space's members and modules, the developer screens, sign out;
 * «Install app» (MB1, D44) while the browser offers to install.
 */
import { useNavigate } from '@tanstack/react-router';
import { Icon, panes, useMe, type Workspace } from '@koles/client';
import { CountText } from './nav-badge.tsx';
import { MenuItem } from './ui.tsx';
import { ModuleToggles } from './sidebar.tsx';
import { personPath } from './person.tsx';
import { useWorkspace } from './workspace.tsx';
import { SETTINGS_PATH, useJoinRequests } from './space-settings.tsx';
import { TOKENS_PATH } from './api-settings.tsx';
import { WEBHOOKS_PATH } from './webhook-settings.tsx';
import { useUi, type Density, type Theme } from './theme.tsx';
import { install, useCanInstall } from './pwa.ts';
import { usePush } from './push.ts';
import type { ShellApi } from './shell.tsx';

/** Reset layout: one pane with the screen in focus; every other tab closes (⌥⇧T brings them back one by one). */
export function resetLayout(ws: Workspace) {
  ws.exitFullView();
  const keep = ws.focusedTabId();
  for (const p of panes(ws.getState().root)) for (const t of p.tabs) if (t.id !== keep) ws.closeTab(t.id);
}

/** The licences of what is built into the app (`vite.config.ts` serves the repository's THIRD_PARTY_NOTICES.md there). */
export const NOTICES_PATH = '/third-party-notices.txt';

export function ProfileMenu({ shell, onClose }: { shell: ShellApi; onClose: () => void }) {
  const me = useMe();
  const ui = useUi();
  const ws = useWorkspace();
  const nav = useNavigate();
  const go = (path: string) => {
    onClose();
    void nav({ href: `${shell.base}${path}` });
  };
  const manager = me.role === 'owner' || me.role === 'admin';
  const requests = useJoinRequests().length;
  const mac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform);
  return (
    <div className="flex flex-col">
      <div className="px-2 py-1.5">
        <div className="truncate font-semibold">{me.account.name}</div>
        <div className="truncate text-[12px] text-muted">
          {me.account.email} · {me.role} in {me.tenant.name}
        </div>
      </div>
      <Sep />
      <MenuItem icon={<Icon name="user" size={16} />} onClick={() => go(personPath(me.account.id))} testId="menu-profile">
        Your profile
      </MenuItem>
      <Segmented<Theme> label="Theme" value={ui.prefs.theme} options={[['light', 'Light'], ['dark', 'Dark']]} onChange={ui.setTheme} testId="menu-theme" />
      <Segmented<Density> label="Density" value={ui.prefs.density} options={[['compact', 'Compact'], ['comfortable', 'Comfortable']]} onChange={ui.setDensity} testId="menu-density" />
      <PushSwitch testId="menu-push" />
      <Sep />
      <MenuItem
        icon={<Icon name="keyboard" size={16} />}
        hint="?"
        onClick={() => {
          onClose();
          ui.setShortcutsOpen(true);
        }}
        testId="menu-shortcuts"
      >
        Keyboard shortcuts
      </MenuItem>
      <MenuItem icon={<Icon name="panel" size={16} />} hint={mac ? '⌘.' : 'Ctrl+.'} onClick={() => (ui.toggleSidebar(), onClose())} testId="menu-sidebar">
        {ui.prefs.sidebar ? 'Hide the sidebar' : 'Show the sidebar'}
      </MenuItem>
      <MenuItem icon={<Icon name="restore" size={16} />} onClick={() => (resetLayout(ws), onClose())} testId="menu-reset-layout">
        Reset layout
      </MenuItem>
      <InstallAppItem onDone={onClose} />
      <Sep />
      <MenuItem icon={<Icon name="settings" size={16} />} onClick={() => go(SETTINGS_PATH)} testId="menu-space-settings">
        Space settings
        {me.tenant.kind === 'personal' && <span className="ml-1.5 text-[11.5px] text-muted">· only you</span>}
        {manager && requests > 0 && <RequestsBadge n={requests} />}
      </MenuItem>
      {me.tenant.kind === 'team' && (
        <MenuItem icon={<Icon name="users" size={16} />} onClick={() => go('/settings/members')} testId="menu-members">
          {me.demo ? 'Members' : 'Members and invites'}
        </MenuItem>
      )}
      {me.role !== 'guest' && !me.demo && (
        <MenuItem icon={<Icon name="key" size={16} />} onClick={() => go(TOKENS_PATH)} testId="menu-tokens">
          API tokens and MCP
        </MenuItem>
      )}
      {manager && (
        <MenuItem icon={<Icon name="webhook" size={16} />} onClick={() => go(WEBHOOKS_PATH)} testId="menu-webhooks">
          Webhooks
        </MenuItem>
      )}
      {manager && (
        <div className="px-1 py-1" data-testid="menu-modules">
          <div className="px-1 pb-0.5 text-[11.5px] text-muted">Modules in this space</div>
          <ModuleToggles testPrefix="menu-toggle" />
        </div>
      )}
      <MenuItem icon={<Icon name="activity" size={16} />} onClick={() => go('/dev')} testId="menu-dev">
        API · metrics
      </MenuItem>
      {import.meta.env.DEV && (
        <MenuItem icon={<Icon name="code" size={16} />} onClick={() => go('/dev/discussion')} testId="nav-dev-discussion">
          Discussions (dev)
        </MenuItem>
      )}
      <a href={NOTICES_PATH} target="_blank" rel="noopener" onClick={onClose} className="flex h-(--nav-row-h) items-center gap-2 rounded-md px-2 hover:bg-hover focus-visible:bg-hover focus-visible:outline-none" data-testid="menu-notices">
        <span className="flex w-4 justify-center text-muted"><Icon name="info" size={16} /></span>
        Open-source licenses
      </a>
      <Sep />
      <MenuItem icon={<Icon name="logout" size={16} />} onClick={() => void shell.signOutOf(me.account.id)} testId="menu-sign-out">
        {me.demo ? 'Leave the demo' : `Sign out of ${me.account.email}`}
      </MenuItem>
    </div>
  );
}

/** Notifications of this browser (web push, ADR 0026) for the account; not shown where there is no push to switch. */
export function PushSwitch({ testId }: { testId: string }) {
  const { state, busy, error, set } = usePush(useMe().account.id);
  if (!state || state === 'none') return null;
  const note =
    error ?? (state === 'blocked' ? 'Notifications of this site are blocked in the browser’s settings.' : state === 'install' ? 'For notifications, add Koles to the Home Screen first.' : null);
  return (
    <div data-state={state}>
      {state !== 'install' && <Segmented<'off' | 'on'> label="Notifications" value={state === 'on' ? 'on' : 'off'} options={[['off', 'Off'], ['on', 'On']]} onChange={(v) => !busy && void set(v === 'on')} testId={testId} />}
      {note && (
        <p className={`px-2 pb-1 text-[11.5px] ${error ? 'text-red-600' : 'text-muted'}`} role={error ? 'alert' : undefined} data-testid={`${testId}-note`}>
          {note}
        </p>
      )}
    </div>
  );
}

/** Join requests waiting (owners and admins): the badge on the ways into Space settings. */
export function RequestsBadge({ n }: { n: number }) {
  return (
    <span className="ml-1.5 inline-flex h-[16px] min-w-[16px] items-center justify-center rounded-full bg-accent px-[4px] align-[-0.2em] text-[11px] font-semibold text-on-accent" data-testid="requests-badge" aria-label={`${n} join ${n === 1 ? 'request' : 'requests'}`}>
      <CountText>{String(n)}</CountText>
    </span>
  );
}

/**
 * «Install app» (D44, MB1): the browser's install prompt, kept by `pwa.ts` — shown only while the browser offers one (the
 * manifest and the service worker qualify, the app is not installed yet).
 */
function InstallAppItem({ onDone }: { onDone: () => void }) {
  const can = useCanInstall();
  if (!can) return null;
  return (
    <MenuItem
      icon={<Icon name="download" size={16} />}
      onClick={() => {
        onDone();
        void install();
      }}
      testId="menu-install"
    >
      Install app
    </MenuItem>
  );
}

function Sep() {
  return <div className="my-1 h-px bg-line" />;
}

/** A labelled choice of two or three (theme, density) — the profile menu's and the phone's You. */
export function Segmented<T extends string>({ label, value, options, onChange, testId }: { label: string; value: T; options: Array<[T, string]>; onChange: (v: T) => void; testId: string }) {
  return (
    <div className="flex h-(--nav-row-h) items-center gap-2 px-2" role="group" aria-label={label} data-testid={testId}>
      <span className="flex-1 text-[13px]">{label}</span>
      <span className="flex rounded-md border border-line p-0.5">
        {options.map(([v, text]) => (
          <button
            key={v}
            type="button"
            aria-pressed={value === v}
            data-value={v}
            onClick={() => onChange(v)}
            className={`h-5 rounded px-1.5 text-[11.5px] ${value === v ? 'bg-active font-medium text-fg' : 'text-muted hover:text-fg'}`}
          >
            {text}
          </button>
        ))}
      </span>
    </div>
  );
}
