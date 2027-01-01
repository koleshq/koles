/**
 * You (MB1; prototype `mobile/MobileApp.tsx` You — behaviour, D44): who you are here and your profile — with your status
 * line (M4, the messenger's section of the profile), the space and the switcher, Space settings and members, the space's
 * modules (owners and admins), the theme and
 * density (W2 — the desktop's, no skin of its own: Q2), «Install app» (D44), the sync state, sign out. The phone's You tab;
 * on the desktop the same screen at `/you`.
 *
 * The space switcher on the phone is a bottom sheet with the desktop's switcher inside (`SpaceMenu`, rail.tsx): from here
 * (Switch) or a long press on the You tab.
 */
import { useState, type ReactNode } from 'react';
import { Icon, useMe, useSyncState } from '@koles/client';
import { useShell } from '../shell.tsx';
import { Avatar, personPath } from '../person.tsx';
import { SpaceIcon } from '../spaces.tsx';
import { SpaceMenu } from '../rail.tsx';
import { NOTICES_PATH, PushSwitch, Segmented } from '../profile-menu.tsx';
import { ModuleToggles } from '../sidebar.tsx';
import { SETTINGS_PATH } from '../space-settings.tsx';
import { TOKENS_PATH } from '../api-settings.tsx';
import { WEBHOOKS_PATH } from '../webhook-settings.tsx';
import { useUi, type Density, type Theme } from '../theme.tsx';
import { install, isInstalled, useCanInstall } from '../pwa.ts';
import { Eyebrow, MobileHeader, useMobileNav, useOpenAddress } from './stack.tsx';

export function YouScreen() {
  const me = useMe();
  const shell = useShell();
  const ui = useUi();
  const nav = useMobileNav();
  const go = useOpenAddress(shell.base);
  const [ownSheet, setOwnSheet] = useState(false); // on the desktop (no phone shell to hold it)
  const openSheet = () => (nav ? nav.setSheet(true) : setOwnSheet(true));
  const sync = useSyncState();
  const manager = me.role === 'owner' || me.role === 'admin';
  return (
    <div className="h-full overflow-y-auto pb-8" data-testid="mobile-you">
      <MobileHeader title="You" />
      <button type="button" onClick={() => go(personPath(me.account.id))} className="mx-4 flex w-[calc(100%-2rem)] items-center gap-3 rounded-lg border border-line p-3 text-left active:bg-hover" data-testid="mobile-you-profile">
        <Avatar id={me.account.id} name={me.account.name} size={48} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[17px] font-semibold">{me.account.name || me.account.email}</span>
          <span className="block truncate text-[13px] text-muted">{me.account.email}</span>
          <span className="block truncate text-[12px] text-muted">
            {me.role} in {me.tenant.name}
          </span>
        </span>
        <Chevron />
      </button>
      <Row icon={<Icon name="user" size={20} />} onClick={() => go(personPath(me.account.id))} right={<Chevron />} testId="mobile-you-status">
        Profile and status
      </Row>

      <Eyebrow>Space</Eyebrow>
      <button type="button" onClick={openSheet} className="flex min-h-14 w-full items-center gap-3 pl-4 text-left active:bg-hover" data-testid="mobile-you-space">
        <SpaceIcon name={me.tenant.name} kind={me.tenant.kind} />
        <span className="flex min-h-14 min-w-0 flex-1 items-center gap-2 border-b border-line pr-4">
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[15px] font-medium">{me.tenant.name}</span>
            <span className="block truncate text-[12.5px] text-muted">{me.tenant.kind === 'personal' ? 'Personal · only you' : `Team · ${me.members.length} ${me.members.length === 1 ? 'member' : 'members'}`}</span>
          </span>
          <span className="text-[13px] font-medium text-accent-ink">Switch</span>
        </span>
      </button>
      <Row icon={<Icon name="settings" size={20} />} onClick={() => go(SETTINGS_PATH)} right={<Chevron />} testId="mobile-you-settings">
        Space settings
      </Row>
      {me.tenant.kind === 'team' && (
        <Row icon={<Icon name="users" size={20} />} onClick={() => go('/settings/members')} right={<Chevron />} testId="mobile-you-members">
          {me.demo ? 'Members' : 'Members and invites'}
        </Row>
      )}
      {me.role !== 'guest' && !me.demo && (
        <Row icon={<Icon name="key" size={20} />} onClick={() => go(TOKENS_PATH)} right={<Chevron />} testId="mobile-you-tokens">
          API tokens and MCP
        </Row>
      )}
      {manager && (
        <Row icon={<Icon name="webhook" size={20} />} onClick={() => go(WEBHOOKS_PATH)} right={<Chevron />} testId="mobile-you-webhooks">
          Webhooks
        </Row>
      )}
      {manager && (
        <>
          <Eyebrow>Modules in this space</Eyebrow>
          <div className="px-3 text-[14px]" data-testid="mobile-you-modules">
            <ModuleToggles testPrefix="mobile-toggle" />
          </div>
        </>
      )}

      <Eyebrow>Settings</Eyebrow>
      <div className="space-y-2 border-b border-line py-2 pr-2 pl-2 text-[15px]">
        <Segmented<Theme> label="Theme" value={ui.prefs.theme} options={[['light', 'Light'], ['dark', 'Dark']]} onChange={ui.setTheme} testId="mobile-you-theme" />
        <Segmented<Density> label="Density" value={ui.prefs.density} options={[['compact', 'Compact'], ['comfortable', 'Comfortable']]} onChange={ui.setDensity} testId="mobile-you-density" />
        <PushSwitch testId="mobile-you-push" />
      </div>
      <InstallRow />
      <div className="flex h-12 items-center gap-3 border-b border-line pr-4 pl-4 text-[13px] text-muted" data-testid="mobile-you-sync">
        <span className={`size-2 rounded-full ${{ online: 'bg-emerald-500', connecting: 'bg-amber-400', offline: 'bg-red-500' }[sync.conn]}`} aria-hidden="true" />
        Sync: {sync.conn}
        {sync.pending > 0 && ` · ${sync.pending} waiting to send`}
      </div>
      <a href={NOTICES_PATH} target="_blank" rel="noopener" className="flex h-12 items-center border-b border-line px-4 text-[13px] text-muted active:bg-hover" data-testid="mobile-you-notices">
        Open-source licenses
      </a>
      <Row icon={<Icon name="logout" size={20} />} onClick={() => void shell.signOutOf(me.account.id)} testId="mobile-you-sign-out">
        {me.demo ? 'Leave the demo' : `Sign out of ${me.account.email}`}
      </Row>
      {!nav && ownSheet && <SpaceSheet onClose={() => setOwnSheet(false)} />}
    </div>
  );
}

/** «Install app» (D44): the browser's prompt when it offers one; installed — says so; otherwise how to add it by hand. */
function InstallRow() {
  const can = useCanInstall();
  if (isInstalled())
    return (
      <Row icon={<Icon name="download" size={20} />} testId="mobile-you-installed">
        Installed as an app
      </Row>
    );
  if (can)
    return (
      <Row icon={<Icon name="download" size={20} />} onClick={() => void install()} testId="mobile-you-install">
        Install app
      </Row>
    );
  return (
    <div className="flex min-h-12 items-center gap-3 border-b border-line py-2 pr-4 pl-4 text-[13px] text-muted" data-testid="mobile-you-install-hint">
      <span className="flex w-5 justify-center"><Icon name="download" size={20} /></span>
      To install, use your browser’s menu → Add to Home Screen.
    </div>
  );
}

function Row({ icon, children, onClick, right, testId }: { icon: ReactNode; children: ReactNode; onClick?: () => void; right?: ReactNode; testId: string }) {
  const body = (
    <>
      <span className="flex w-5 justify-center text-muted">{icon}</span>
      <span className="flex h-full min-w-0 flex-1 items-center gap-3 border-b border-line pr-4">
        <span className="min-w-0 flex-1 truncate">{children}</span>
        {right}
      </span>
    </>
  );
  return onClick ? (
    <button type="button" onClick={onClick} className="flex h-12 w-full items-center gap-3 pl-4 text-left text-[15px] active:bg-hover" data-testid={testId}>
      {body}
    </button>
  ) : (
    <div className="flex h-12 w-full items-center gap-3 pl-4 text-[15px]" data-testid={testId}>
      {body}
    </div>
  );
}

const Chevron = () => <Icon name="chevronRight" size={18} className="text-muted" />;

/** The space switcher as a bottom sheet: the desktop's switcher (`SpaceMenu`) — spaces by account, settings, sign out. */
export function SpaceSheet({ onClose }: { onClose: () => void }) {
  const shell = useShell();
  return (
    <div className="fixed inset-0 z-[60] flex flex-col justify-end bg-black/40" onPointerDown={onClose} data-testid="mobile-space-sheet-backdrop">
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Spaces"
        className="max-h-[85dvh] overflow-y-auto rounded-t-xl border-t border-line bg-elevated px-3 pb-[max(env(safe-area-inset-bottom),12px)] text-[14px] shadow-pop"
        onPointerDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.key === 'Escape' && onClose()}
        data-testid="mobile-space-sheet"
      >
        <div className="mx-auto mt-2 h-1 w-9 rounded-full bg-line-strong" aria-hidden="true" />
        <div className="flex items-center justify-between pt-2 pb-1">
          <span className="px-1 text-[11.5px] font-semibold tracking-wide text-muted uppercase">Spaces</span>
          <button type="button" onClick={onClose} className="flex h-9 w-9 items-center justify-center rounded-md text-muted active:bg-hover" aria-label="Close" data-testid="mobile-space-sheet-close">
            <Icon name="x" size={20} />
          </button>
        </div>
        <SpaceMenu shell={shell} onDone={onClose} />
      </div>
    </div>
  );
}
