/**
 * The rail (W2, prototype `components/Rail.tsx`): the narrow column on the left of every screen of a space.
 * Top to bottom — the space (its switcher: spaces by account, Space settings with the join requests waiting — I1), Inbox
 * with its badge (ADR 0018 §3: first in the navigation), one item per **enabled** module (built from the loaded
 * `ClientModule`s, not hard-coded — Tasks and Messages appear with their modules), then Layouts (W1's menu), Members (a team space), `?`, the theme switch, the sync state and the avatar → profile menu.
 *
 * An item is a link into the space: a click opens it in the focused pane; ⌥-click (⌥↵) — in a split on the right; a drag
 * onto a pane (D39) — onto its edge (a split) or its centre (a new tab there). Full view hides the rail (the pane fills
 * the window; «Exit full view» brings it back).
 *
 * The rail is 60 px wide whatever the browser's default font, so the widths inside it are in px too, not in rem.
 */
import { useRef, useState, type ReactNode, type Ref } from 'react';
import { useLocation, useNavigate } from '@tanstack/react-router';
import { Icon, addressOf, useAddressDrag, useInboxCount, useMe, useSyncState, useWorkspaceState, type ClientModule } from '@koles/client';
import { AccountSpaces, SpaceIcon } from './spaces.tsx';
import { LayoutsMenu, useWorkspace } from './workspace.tsx';
import { NavBadge } from './nav-badge.tsx';
import { countedName } from './nav-count.ts';
import { ProfileMenu, RequestsBadge } from './profile-menu.tsx';
import { SETTINGS_PATH, useJoinRequests } from './space-settings.tsx';
import { Avatar } from './person.tsx';
import { useUi } from './theme.tsx';
import { Popover } from './ui.tsx';
import type { ShellApi } from './shell.tsx';

/* ------------------------------------------------------------------ items */

/** An item of the rail: a link into the space — click, ⌥-click / ⌥↵ (a split), a drag into the workspace (D39). `name`: what is read out, when it is more than the label. */
function RailLink({ base, to, label, name, icon, testId, badge, exact }: { base: string; to: string; label: string; name?: string; icon: ReactNode; testId: string; badge?: ReactNode; exact?: boolean }) {
  const nav = useNavigate();
  const loc = useLocation();
  const ws = useWorkspace();
  const address = addressOf(base, to, '') ?? '/';
  const { setNodeRef, listeners } = useAddressDrag(address, label);
  const active = loc.pathname === to || (!exact && loc.pathname.startsWith(`${to}/`));
  return (
    <a
      href={to}
      ref={setNodeRef}
      {...listeners}
      draggable={false}
      title={`${label} — ⌥-click opens it in a split`}
      aria-label={name}
      aria-current={active ? 'page' : undefined}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        if (e.altKey) ws.split(undefined, address);
        else void nav({ href: to });
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && e.altKey) {
          e.preventDefault();
          ws.split(undefined, address);
        }
      }}
      className={`group relative flex w-[48px] flex-col items-center gap-0.5 rounded-lg py-1 text-[10px] leading-3 font-medium outline-none focus-visible:ring-2 focus-visible:ring-accent/50 ${active ? 'active text-fg' : 'text-muted hover:text-fg'}`}
      data-testid={testId}
    >
      <span className={`relative flex h-[32px] w-[32px] items-center justify-center rounded-lg ${active ? 'bg-active text-accent' : 'group-hover:bg-hover'}`} data-nav-tile>
        {icon}
        {badge}
      </span>
      <span className="max-w-full truncate" data-nav-label>{label}</span>
    </a>
  );
}

/** Inbox — first in the navigation (ADR 0018 §3); its badge is the items open now, live. */
function InboxLink({ base }: { base: string }) {
  const n = useInboxCount();
  return (
    <RailLink
      base={base}
      to={`${base}/inbox`}
      label="Inbox"
      name={countedName('Inbox', n, inboxBadgeLabel(n))}
      testId="nav-inbox"
      icon={<Icon name="inbox" size={20} />}
      badge={<NavBadge n={n} testId="inbox-badge" />}
    />
  );
}

/** A module's item with its count (`ClientModule.useBadge` — Messages: what is unread), live. */
function BadgedModuleLink({ base, m, useBadge }: { base: string; m: ClientModule; useBadge: () => number }) {
  // the module's hook is fixed for this component's life (keyed by module)
  // eslint-disable-next-line react/hooks
  const n = useBadge();
  return (
    <RailLink
      base={base}
      to={`${base}/m/${m.name}`}
      label={m.title}
      name={countedName(m.title, n, `${n} unread`)}
      testId={`nav-${m.name}`}
      icon={<Icon name={m.icon} size={20} />}
      badge={<NavBadge n={n} testId={`nav-${m.name}-badge`} />}
    />
  );
}

/** “1 needs you” / “3 need you”. */
export const inboxBadgeLabel = (n: number) => `${n} ${n === 1 ? 'needs' : 'need'} you`;

/** A button of the rail's lower group. */
function RailButton({ title, onClick, children, testId, pressed, btnRef }: { title: string; onClick: () => void; children: ReactNode; testId: string; pressed?: boolean; btnRef?: Ref<HTMLButtonElement> }) {
  return (
    <button
      ref={btnRef}
      type="button"
      title={title}
      aria-label={title}
      aria-expanded={pressed}
      onClick={onClick}
      data-testid={testId}
      className={`flex h-[32px] w-[32px] items-center justify-center rounded-lg outline-none hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-accent/50 ${pressed ? 'bg-active text-fg' : 'text-muted'}`}
    >
      {children}
    </button>
  );
}

/* ------------------------------------------------------------------ the space */

/** The top of the rail: the space (its initial and name); opens the switcher — spaces grouped by account, sign-out. */
function SpaceSwitcher({ shell }: { shell: ShellApi }) {
  const me = useMe();
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const several = shell.accounts.length > 1;
  return (
    <div className="relative mb-1">
      <button
        ref={btn}
        onClick={() => setOpen((o) => !o)}
        className={`flex w-[48px] flex-col items-center gap-0.5 rounded-lg py-1 outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-accent/50 ${open ? 'bg-active' : ''}`}
        data-testid="space-switcher"
        aria-expanded={open}
        title={`${me.tenant.name} · ${me.account.email} — switch space (${navigator.platform.toLowerCase().includes('mac') ? '⌥⌘1…9' : 'Ctrl+Alt+1…9'})`}
      >
        <SpaceIcon name={me.tenant.name} kind={me.tenant.kind} />
        <span className="max-w-full truncate px-0.5 text-[10px] leading-3 font-semibold text-fg" data-testid="space-name">
          {me.tenant.name}
        </span>
        <span className="sr-only" data-testid="me-name">
          {several ? me.account.email : me.account.name} · {me.role}
        </span>
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchor={btn} label="Spaces" testId="space-menu" className="top-0 left-full ml-2 max-h-[80vh] w-72 overflow-auto p-2">
        <SpaceMenu shell={shell} onDone={() => setOpen(false)} />
      </Popover>
    </div>
  );
}

/**
 * The space switcher's content: who you are here, Space settings (with the join requests waiting), the spaces of every
 * signed-in account, a new space, another account, sign out. The rail shows it in a popover; the phone — in a bottom
 * sheet (long-press You, MB1): the same switcher.
 */
export function SpaceMenu({ shell, onDone }: { shell: ShellApi; onDone: () => void }) {
  const me = useMe();
  const nav = useNavigate();
  const { slug, accounts, open: openSpace, signOutOf, signOutAll } = shell;
  const several = accounts.length > 1;
  const waiting = useJoinRequests().length;
  const requests = me.role === 'owner' || me.role === 'admin' ? waiting : 0;
  return (
    <>
      <div className="px-1 pb-1.5 text-[12px] text-muted">
        {me.tenant.name} · {several ? me.account.email : me.account.name} · {me.role}
        {me.tenant.kind === 'personal' && (
          <span className="ml-1 rounded bg-hover px-1 text-[11px]" data-testid="space-only-you">
            only you
          </span>
        )}
      </div>
      <button
        className="mb-1.5 flex w-full items-center rounded px-2 py-1.5 text-left hover:bg-hover"
        onClick={() => {
          onDone();
          void nav({ href: `${shell.base}${SETTINGS_PATH}` });
        }}
        data-testid="space-settings-open"
      >
        <span className="flex-1">Space settings</span>
        {requests > 0 && <RequestsBadge n={requests} />}
      </button>
      <AccountSpaces
        accounts={accounts}
        current={slug}
        onPick={(s, a) => {
          onDone();
          void openSpace(s.slug, a.account.id);
        }}
        onSignOut={(a) => {
          onDone();
          void signOutOf(a.account.id);
        }}
      />
      <div className="mt-1.5 flex flex-col border-t border-line pt-1.5">
        {!me.demo && (
          <>
            <button className="rounded px-2 py-1.5 text-left hover:bg-hover" onClick={() => void nav({ href: `/new?account=${me.account.id}` })} data-testid="space-new">
              <Icon name="plus" size={14} /> Create a space
            </button>
            <button className="rounded px-2 py-1.5 text-left hover:bg-hover" onClick={() => void nav({ href: '/login?add=1' })} data-testid="account-add">
              <Icon name="plus" size={14} /> Add an account
            </button>
          </>
        )}
        <button className="rounded px-2 py-1.5 text-left text-muted hover:bg-hover" onClick={() => void signOutAll()} data-testid="logout">
          {me.demo ? 'Leave the demo' : several ? 'Sign out of all accounts' : 'Sign out'}
        </button>
      </div>
    </>
  );
}

/* ------------------------------------------------------------------ the rail */

export function Rail({ shell, modules }: { shell: ShellApi; modules: Record<string, ClientModule> }) {
  const me = useMe();
  const ui = useUi();
  const ws = useWorkspace();
  const state = useWorkspaceState(ws);
  const { base } = shell;
  const [layouts, setLayouts] = useState(false);
  const [profile, setProfile] = useState(false);
  const layoutsBtn = useRef<HTMLButtonElement>(null);
  const profileBtn = useRef<HTMLButtonElement>(null);
  const activeLayout = state.layouts.find((l) => l.id === state.activeLayoutId)?.name;
  const dark = ui.prefs.theme === 'dark';
  // pl-px: the room of the line on the right, so the tiles and their counters stand on whole pixels
  return (
    <nav className="flex h-full w-(--rail-w) shrink-0 flex-col items-center gap-1 border-r border-line bg-rail py-2 pl-px" aria-label="Space" data-testid="rail">
      <SpaceSwitcher shell={shell} />
      <InboxLink base={base} />
      <span className="my-1 h-px w-6 bg-line" aria-hidden="true" />
      {Object.values(modules).map((m) =>
        m.useBadge ? (
          <BadgedModuleLink key={m.name} base={base} m={m} useBadge={m.useBadge} />
        ) : (
          <RailLink key={m.name} base={base} to={`${base}/m/${m.name}`} label={m.title} testId={`nav-${m.name}`} icon={<Icon name={m.icon} size={20} />} />
        ),
      )}
      <span className="flex-1" />
      {me.tenant.kind === 'team' && <RailLink base={base} to={`${base}/settings/members`} label="Members" testId="nav-members" icon={<Icon name="users" size={20} />} />}
      <div className="relative">
        <RailButton btnRef={layoutsBtn} title={activeLayout ? `Layouts · ${activeLayout}` : 'Layouts'} onClick={() => setLayouts((o) => !o)} testId="nav-layouts" pressed={layouts}>
          <Icon name="layouts" size={20} />
        </RailButton>
        <Popover open={layouts} onClose={() => setLayouts(false)} anchor={layoutsBtn} label="Layouts" className="bottom-0 left-full ml-4 w-72 p-0!">
          <LayoutsMenu onClose={() => setLayouts(false)} />
        </Popover>
      </div>
      <RailButton title="Keyboard shortcuts (?)" onClick={() => ui.setShortcutsOpen(true)} testId="rail-shortcuts">
        <Icon name="keyboard" size={20} />
      </RailButton>
      <RailButton title={dark ? 'Light theme' : 'Dark theme'} onClick={ui.toggleTheme} testId="rail-theme">
        {dark ? <Icon name="sun" size={20} /> : <Icon name="moon" size={20} />}
      </RailButton>
      <SyncDot />
      <div className="relative">
        <button
          ref={profileBtn}
          type="button"
          onClick={() => setProfile((o) => !o)}
          className="mt-1 rounded-full p-0.5 outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-accent/50"
          title={`${me.account.name} — profile, theme, density`}
          aria-label="Profile and settings"
          aria-expanded={profile}
          data-testid="profile-button"
        >
          <Avatar id={me.account.id} name={me.account.name} size={28} />
        </button>
        <Popover open={profile} onClose={() => setProfile(false)} anchor={profileBtn} label="Profile and settings" testId="profile-menu" className="bottom-0 left-full ml-4 w-72">
          <ProfileMenu shell={shell} onClose={() => setProfile(false)} />
        </Popover>
      </div>
    </nav>
  );
}

/** The connection of the space's sync: a dot; its numbers (cursor, pending, timings) show on hover / focus. */
function SyncDot() {
  const s = useSyncState();
  const dot = { online: 'bg-emerald-500', connecting: 'bg-amber-400', offline: 'bg-red-500' }[s.conn];
  return (
    <div className="group relative flex h-6 w-[32px] items-center justify-center" data-testid="sync-status">
      <span tabIndex={0} className={`size-2 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-accent/50 ${dot}`} aria-label={`Sync: ${s.conn}`} role="status" />
      <div className="invisible absolute bottom-0 left-full z-40 ml-2 w-64 rounded-md border border-line bg-elevated px-2.5 py-1.5 text-[11px] text-muted shadow-pop group-focus-within:visible group-hover:visible">
        <div>
          <span data-testid="conn">{s.conn}</span> · cursor <span data-testid="cursor">{s.cursor}</span>
        </div>
        <div>
          pending <span data-testid="pending">{s.pending}</span> · UI <span data-testid="optimistic-ms">{s.metrics.lastOptimisticMs?.toFixed(1) ?? '—'}</span> ms · server {s.metrics.lastServerMs?.toFixed(1) ?? '—'} ms
        </div>
      </div>
    </div>
  );
}
