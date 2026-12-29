/**
 * Where you land (identity-spaces-grill, "routing after sign-in"): invites waiting → show them; otherwise the last
 * space on this device, the only space, or a choice; no space at all → the team spaces bound to your mail domain, if any
 * ("your colleagues are already on Koles": Join at once or Ask to join — ADR 0012 §4, I1), else create one ("a team for
 * acme.com" or "just for me", with the work-address warning). Plus the invite link screen and "no access".
 *
 * Several accounts can be signed in on the device (ADR 0012 §6): these screens see all of them, grouped by account;
 * `/?account=<id>` narrows the landing to one account (right after "add account").
 */
import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams } from '@tanstack/react-router';
import { Icon, api, joinByDomain, lastDeviceSpace, lastSpace, listAccounts, loadAccount, spacePath, type AccountMe, type DeviceAccount, type DomainSpace, type PendingInvite, type SpaceRef } from '@koles/client';
import { Card, ghostCls, inputCls, primaryCls, rememberNext } from './login.tsx';

const PUBLIC = /@(gmail\.com|googlemail\.com|outlook\.com|hotmail\.com|live\.com|yahoo\.com|icloud\.com|me\.com|proton\.me|protonmail\.com|yandex\.(ru|com)|ya\.ru|mail\.ru|aol\.com|gmx\.[a-z.]+)$/i;

function Loading() {
  return <div className="p-8 text-sm text-zinc-400">Loading…</div>;
}

const accountParam = () => new URLSearchParams(location.search).get('account');

/** The device's signed-in accounts, or a redirect to /login (remembering where we were). */
function useDevice() {
  const nav = useNavigate();
  const [accounts, setAccounts] = useState<DeviceAccount[] | null>(null);
  useEffect(() => {
    void listAccounts().then(async (r) => {
      if (r.accounts.length) return setAccounts(r.accounts);
      rememberNext(location.pathname);
      await nav({ to: '/login' });
      return undefined;
    });
  }, [nav]);
  return accounts;
}

export function Home() {
  const nav = useNavigate();
  const device = useDevice();
  const [later, setLater] = useState(false);
  const [createInstead, setCreateInstead] = useState(false);
  const focus = accountParam();
  const accounts = device && focus && device.some((a) => a.account.id === focus) ? device.filter((a) => a.account.id === focus) : device;
  const invites = (accounts ?? []).flatMap((a) => a.invites.map((i) => ({ ...i, accountId: a.account.id })));

  const target = accounts && !(invites.length && !later) ? pick(accounts) : null;
  useEffect(() => {
    if (target) void nav({ href: spacePath(target), replace: true });
  }, [target, nav]);

  if (!accounts || target) return <Loading />;
  if (invites.length && !later) return <Invites invites={invites} emails={accounts.map((a) => a.account.email)} onLater={() => setLater(true)} />;
  // An account with no space yet whose mail domain is bound to team spaces: colleagues first (grill, routing after sign-in).
  const newcomer = accounts.find((a) => !a.spaces.length && (a.domainSpaces ?? []).length);
  if (newcomer && !createInstead) return <Colleagues me={newcomer} onCreate={() => setCreateInstead(true)} />;
  if (accounts.some((a) => a.spaces.length)) return <SpacePicker accounts={accounts} />;
  if (newcomer) return <CreateSpace me={newcomer} first />;
  return <CreateSpace me={accounts[0]!} first />;
}

/** The last space of this device (any account still in it), else the account's last, else the only one; null = choose. */
function pick(accounts: DeviceAccount[]): string | null {
  const all = accounts.flatMap((a) => a.spaces.map((s) => s.slug));
  const last = [lastDeviceSpace(), ...accounts.map((a) => lastSpace(a.account.id))].find((s) => s && all.includes(s));
  if (last) return last;
  return all.length === 1 ? all[0]! : null;
}

function Invites({ invites, emails, onLater }: { invites: Array<PendingInvite & { accountId: string }>; emails: string[]; onLater: () => void }) {
  const nav = useNavigate();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const accept = async (i: PendingInvite & { accountId: string }) => {
    setBusy(i.id);
    setError(null);
    try {
      const r = await api<{ result: { slug: string } }>('POST', '/v1/invites/accept', { id: i.id }, { account: i.accountId });
      await nav({ href: spacePath(r.result.slug) });
    } catch (e) {
      setError((e as Error).message);
      setBusy(null);
    }
  };
  return (
    <Card title="You’re invited" subtitle={`Signed in as ${emails.join(', ')}`}>
      <ul className="divide-y divide-zinc-100 rounded-md border border-zinc-200 bg-white" data-testid="invites">
        {invites.map((i) => (
          <li key={i.id} className="flex items-center justify-between gap-3 px-3 py-2.5">
            <div className="min-w-0">
              <div className="truncate text-sm font-medium">{i.space.name}</div>
              <div className="text-xs text-zinc-500">
                {i.invitedBy} · as {i.role}
              </div>
            </div>
            <button className="rounded-md bg-primary px-3 py-1 text-sm text-on-primary hover:bg-primary-hover disabled:opacity-50" disabled={!!busy} onClick={() => void accept(i)} data-testid={`accept-${i.space.slug}`}>
              {busy === i.id ? 'Joining…' : 'Join'}
            </button>
          </li>
        ))}
      </ul>
      {error && <p className="mt-2 text-sm text-red-600">{error}</p>}
      <button className={`${ghostCls} mt-3`} onClick={onLater} data-testid="invites-later">
        Later
      </button>
    </Card>
  );
}

function SpacePicker({ accounts }: { accounts: DeviceAccount[] }) {
  const nav = useNavigate();
  return (
    <Card title="Choose a space">
      <AccountSpaces accounts={accounts} onPick={(s) => void nav({ href: spacePath(s.slug) })} />
      <button className={`${ghostCls} mt-3`} onClick={() => void nav({ to: '/new' })}>
        <Icon name="plus" size={14} /> Create a space
      </button>
    </Card>
  );
}

/** Spaces of every signed-in account, one group per account with its email as the heading; ⌥⌘1…9 over all of them. */
export function AccountSpaces({ accounts, current, onPick, onSignOut }: { accounts: DeviceAccount[]; current?: string; onPick: (s: SpaceRef, a: DeviceAccount) => void; onSignOut?: (a: DeviceAccount) => void }) {
  let n = 0;
  return (
    <div className="space-y-2" data-testid="space-list">
      {accounts.map((a) => (
        <div key={a.account.id} data-testid="account-group" data-email={a.account.email}>
          <div className="flex items-center justify-between px-1 pb-1">
            <span className="truncate text-xs text-zinc-500" data-testid="account-email">
              {a.account.email}
            </span>
            {onSignOut && (
              <button className="shrink-0 rounded px-1.5 text-[11px] text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700" onClick={() => onSignOut(a)} data-testid={`logout-${a.account.email}`}>
                Sign out
              </button>
            )}
          </div>
          <ul className="divide-y divide-zinc-100 rounded-md border border-zinc-200 bg-white">
            {a.spaces.length === 0 && <li className="px-3 py-2 text-xs text-zinc-400">No spaces yet</li>}
            {a.spaces.map((s) => {
              const i = n++;
              return (
                <li key={s.id}>
                  <button onClick={() => onPick(s, a)} className={`flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm hover:bg-zinc-50 ${s.slug === current ? 'bg-zinc-50' : ''}`} data-testid={`space-${s.slug}`}>
                    <SpaceIcon name={s.name} kind={s.kind} />
                    <span className="min-w-0 flex-1 truncate font-medium">{s.name}</span>
                    <span className="text-xs text-zinc-400">{s.kind === 'personal' ? 'personal' : s.role}</span>
                    {i < 9 && <kbd className="hidden text-[10px] text-zinc-400 sm:inline">⌥⌘{i + 1}</kbd>}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </div>
  );
}

export function SpaceIcon({ name, kind }: { name: string; kind: string }) {
  return <span className={`grid size-6 shrink-0 place-items-center rounded text-[11px] font-semibold ${kind === 'personal' ? 'bg-emerald-600 text-white' : 'bg-primary text-on-primary'}`}>{name.slice(0, 1).toUpperCase()}</span>;
}

/** `/new` (optionally `?account=<id>`): a space for that account, or the device default. */
export function CreateSpaceScreen() {
  const device = useDevice();
  if (!device) return <Loading />;
  const focus = accountParam();
  return <CreateSpace me={device.find((a) => a.account.id === focus) ?? device.find((a) => a.active) ?? device[0]!} />;
}

function CreateSpace({ me, first = false }: { me: AccountMe; first?: boolean }) {
  const nav = useNavigate();
  const domain = me.account.email.split('@')[1] ?? '';
  const work = !PUBLIC.test(me.account.email);
  const hasPersonal = me.spaces.some((s) => s.kind === 'personal');
  const [name, setName] = useState(first && work ? domain.split('.')[0]!.replace(/^./, (c) => c.toUpperCase()) : '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const create = async (kind: 'team' | 'personal') => {
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ result: { slug: string } }>('POST', '/v1/spaces', kind === 'personal' ? { name: 'Personal', kind } : { name, kind }, { account: me.account.id });
      await nav({ href: spacePath(r.result.slug) });
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  const colleagues = (me.domainSpaces ?? []).filter((s) => !s.member);
  return (
    <Card
      title={first ? 'Welcome to Koles' : 'Create a space'}
      subtitle={first ? `Signed in as ${me.account.email}. You are not in any space yet.` : `As ${me.account.email}. A space is where a team keeps its work. Invite people after.`}
    >
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) void create('team');
        }}
      >
        <label className="block text-xs font-medium text-zinc-500">
          {first && work ? `A team space for ${domain}` : 'Space name'}
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Acme" className={`${inputCls} mt-1`} data-testid="space-name-input" maxLength={80} />
        </label>
        <button type="submit" className={primaryCls} disabled={busy || !name.trim()} data-testid="space-create">
          {busy ? 'Creating…' : 'Create team space'}
        </button>
      </form>
      {!hasPersonal && (
        <div className="mt-5 border-t border-zinc-100 pt-4">
          <button className={ghostCls} disabled={busy} onClick={() => void create('personal')} data-testid="space-create-personal">
            Just for me <Icon name="arrowRight" size={14} />
          </button>
          {work && <p className="mt-1 px-2 text-xs text-amber-700">This is a work address — the company controls it. Personal tasks are better kept on a personal email.</p>}
        </div>
      )}
      {error && <p className="mt-2 text-sm text-red-600">{error}</p>}
      {!first && colleagues.length > 0 && (
        <div className="mt-5 border-t border-zinc-100 pt-4">
          <p className="mb-2 text-xs font-medium text-zinc-500">Or join your colleagues on @{domain}</p>
          <ColleagueBlock initial={me} />
        </div>
      )}
      {!first && (
        <button className={`${ghostCls} mt-4`} onClick={() => history.back()}>
          <Icon name="arrowLeft" size={14} /> Back
        </button>
      )}
    </Card>
  );
}

/* ------------------------------------------------------------------ colleagues: spaces bound to your mail domain (ADR 0012 §4) */

/** How often a waiting request is checked (the person learns they are in without reloading; the letter says so too). */
const POLL_MS = 3000;

interface AccountView {
  me: AccountMe;
  refresh: () => Promise<void>;
  /** Spaces whose request waited in this view and that the account is in now: an admin let it in. */
  approved: ReadonlySet<string>;
}

/** The account as the server sees it now — re-read while a request waits for an admin. */
function useAccountView(initial: AccountMe): AccountView {
  const [me, setMe] = useState(initial);
  const [approved, setApproved] = useState<ReadonlySet<string>>(() => new Set());
  const refresh = useCallback(async () => {
    const fresh = await loadAccount(initial.account.id);
    if (!fresh) return;
    setMe((old) => {
      const was = new Set((old.domainSpaces ?? []).filter((s) => s.request === 'pending' && !s.member).map((s) => s.id));
      const now = (fresh.domainSpaces ?? []).filter((s) => s.member && was.has(s.id)).map((s) => s.id);
      if (now.length) setApproved((a) => new Set([...a, ...now]));
      return fresh;
    });
  }, [initial.account.id]);
  const waiting = (me.domainSpaces ?? []).some((s) => s.request === 'pending' && !s.member);
  useEffect(() => {
    if (!waiting) return undefined;
    const t = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(t);
  }, [waiting, refresh]);
  return { me, refresh, approved };
}

/** "Your colleagues are already on Koles" — the landing of an address whose domain is bound to team spaces (grill S8). */
function Colleagues({ me: initial, onCreate }: { me: AccountMe; onCreate: () => void }) {
  const view = useAccountView(initial);
  const { me } = view;
  const spaces = me.domainSpaces ?? [];
  const domain = me.account.email.split('@')[1] ?? '';
  const waitingOnly = spaces.length > 0 && spaces.every((s) => !s.member && s.request === 'pending');
  return (
    <Card
      title={waitingOnly ? 'Waiting for approval' : 'Your colleagues are already on Koles'}
      subtitle={
        <>
          Signed in as {me.account.email}. These spaces let people with an <b className="font-medium text-zinc-700">@{domain}</b> address in.
        </>
      }
    >
      <ColleagueList view={view} />
      {spaces.some((s) => s.request === 'pending' && !s.member) && (
        <p className="mt-3 text-xs text-zinc-500" data-testid="route-waiting">
          An admin has to let you in — you’ll get an email when they do. While you wait you can create your own space; nothing you put there is shared with the team.
        </p>
      )}
      <button className={`${ghostCls} mt-4`} onClick={onCreate} data-testid="route-create-instead">
        Create a new space instead
      </button>
    </Card>
  );
}

/** The colleagues' spaces as a block of another screen (`/new`). */
function ColleagueBlock({ initial }: { initial: AccountMe }) {
  return <ColleagueList view={useAccountView(initial)} />;
}

/** The team spaces of the address's domain: Join (instantly) / Ask to join / Request sent / Declined / Open. */
function ColleagueList({ view }: { view: AccountView }) {
  const { me, refresh, approved } = view;
  const accountId = me.account.id;
  const nav = useNavigate();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const spaces = me.domainSpaces ?? [];
  const join = async (s: DomainSpace) => {
    setBusy(s.id);
    setError(null);
    try {
      const r = await joinByDomain(s.id, accountId);
      if (r.result.status === 'member') await nav({ href: spacePath(r.result.slug) });
      else await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  return (
    <>
      <ul className="space-y-2" data-testid="route-colleagues">
        {spaces.map((s) => (
          <li key={s.id} className="flex items-center gap-3 rounded-md border border-zinc-200 bg-white px-3 py-2.5" data-space-card={s.slug}>
            <SpaceIcon name={s.name} kind="team" />
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium">{s.name}</div>
              <div className="text-xs text-zinc-500">
                Team · {s.members} {s.members === 1 ? 'member' : 'members'} · {s.policy === 'auto' ? `anyone @${s.domain} can join` : 'an admin approves requests'}
              </div>
              {s.member && approved.has(s.id) && (
                <div className="text-xs text-emerald-700" data-testid={`route-approved-${s.slug}`}>
                  You’re in — an admin approved your request.
                </div>
              )}
            </div>
            {s.member ? (
              <button className="rounded-md bg-primary px-3 py-1 text-sm text-on-primary hover:bg-primary-hover" onClick={() => void nav({ href: spacePath(s.slug) })} data-testid={`open-${s.slug}`}>
                Open
              </button>
            ) : s.request ? (
              <span className="text-xs text-zinc-500" data-testid={`request-state-${s.slug}`}>
                {s.request === 'declined' ? (
                  'Declined'
                ) : (
                  <>
                    <Icon name="waiting" size={12} /> Request sent
                  </>
                )}
              </span>
            ) : (
              <button
                className={s.policy === 'auto' ? 'rounded-md bg-primary px-3 py-1 text-sm text-on-primary hover:bg-primary-hover disabled:opacity-50' : 'rounded-md border border-zinc-300 px-3 py-1 text-sm hover:bg-zinc-50 disabled:opacity-50'}
                disabled={!!busy}
                onClick={() => void join(s)}
                data-testid={`join-${s.slug}`}
              >
                {busy === s.id ? '…' : s.policy === 'auto' ? 'Join' : 'Ask to join'}
              </button>
            )}
          </li>
        ))}
      </ul>
      {error && <p className="mt-2 text-sm text-red-600">{error}</p>}
    </>
  );
}

interface InviteInfo {
  id: string;
  email: string;
  role: string;
  space: { name: string; slug: string };
  invitedBy: string;
  status: 'pending' | 'accepted' | 'revoked' | 'expired';
}

/** Add the invited address as another account on this device and come back here. */
function signInAs(email: string, back: string) {
  rememberNext(back);
  location.assign(`/login?add=1#email=${encodeURIComponent(email)}`);
}

export function InviteScreen() {
  const { token } = useParams({ strict: false }) as { token: string };
  const nav = useNavigate();
  const [info, setInfo] = useState<InviteInfo | null | 'missing'>(null);
  const [device, setDevice] = useState<DeviceAccount[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void api<InviteInfo>('GET', `/v1/invites/${encodeURIComponent(token)}`).then(setInfo, () => setInfo('missing'));
    void listAccounts().then((r) => setDevice(r.accounts));
  }, [token]);

  if (info === null || device === null) return <Loading />;
  if (info === 'missing') {
    return (
      <Card title="This invite link does not work" subtitle="Ask the person who invited you for a new one.">
        <HomeLink />
      </Card>
    );
  }
  const mine = device.find((a) => a.account.email.toLowerCase() === info.email.toLowerCase());
  const accept = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ result: { slug: string } }>('POST', '/v1/invites/accept', { token }, { account: mine!.account.id });
      await nav({ href: spacePath(r.result.slug) });
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  if (info.status !== 'pending' && !(info.status === 'accepted' && mine)) {
    return (
      <Card title={`This invite was ${info.status}`} subtitle={`${info.space.name} · for ${info.email}. Ask for a new one if you still need access.`}>
        <HomeLink />
      </Card>
    );
  }
  return (
    <Card
      title={`Join ${info.space.name}`}
      subtitle={
        <>
          {info.invitedBy} invited <b className="font-medium text-zinc-700">{info.email}</b> as {info.role}.
        </>
      }
    >
      {mine ? (
        <button className={primaryCls} disabled={busy} onClick={() => void accept()} data-testid="invite-accept">
          {busy ? 'Joining…' : `Join ${info.space.name}`}
        </button>
      ) : (
        <div className="space-y-3" data-testid={device.length ? 'invite-mismatch' : undefined}>
          {device.length > 0 && (
            <p className="text-sm text-zinc-600">
              Signed in as <b className="font-medium">{device.map((a) => a.account.email).join(', ')}</b>. This invite works only for {info.email}.
            </p>
          )}
          <button className={primaryCls} onClick={() => signInAs(info.email, `/invite/${token}`)} data-testid="invite-sign-in">
            Sign in as {info.email}
          </button>
        </div>
      )}
      {error && <p className="mt-2 text-sm text-red-600">{error}</p>}
    </Card>
  );
}

function HomeLink() {
  const nav = useNavigate();
  return (
    <button className={ghostCls} onClick={() => void nav({ to: '/' })}>
      <Icon name="arrowLeft" size={14} /> Your spaces
    </button>
  );
}

/** A link to a space none of the device's accounts is in — or one that does not exist: the same screen (grill M6). */
export function NoAccess({ emails }: { emails: string[] }) {
  const nav = useNavigate();
  return (
    <Card title="No access" subtitle={`${emails.join(', ')} ${emails.length > 1 ? 'are not members' : 'is not a member'} of this space, or it does not exist.`}>
      <div className="flex flex-col items-start gap-2" data-testid="no-access">
        <button
          className={primaryCls}
          onClick={() => {
            rememberNext(location.pathname);
            void nav({ href: '/login?add=1' });
          }}
          data-testid="no-access-add"
        >
          Sign in with another account
        </button>
        <button className={ghostCls} onClick={() => void nav({ to: '/' })} data-testid="no-access-back">
          <Icon name="arrowLeft" size={14} /> Back to your spaces
        </button>
      </div>
    </Card>
  );
}
