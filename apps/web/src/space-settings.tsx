/**
 * Space settings (I1, ADR 0012 §3–4, ADR 0016 §8; prototype `identity/SpaceSettings.tsx`): what the space is and
 * how people get in. A personal space says it is **only yours** — no members, domains or requests — and offers “Make it a
 * team…” (one way). A team space shows its join requests (owners and admins: Approve / Decline, each with Undo), its members
 * and invites (`MembersPanel`, the same as the Members screen) and the mail domains bound to it with their policy — Off /
 * Ask to join / Join instantly. Binding a public domain (gmail.com…) or one you have no verified address on is refused
 * with the server's reason. A pane screen at `/<space>/settings`, opened from the profile menu, the space switcher, the
 * palette and an inbox item about a join request.
 *
 * “Copy invite link” of the prototype is not here: S0 invites are per address (a one-time link in the letter, ADR 0016
 * §8); a reusable link (role, expiry, uses — grill S7) is not part of S1.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { spacePath, useEntities, useMe, useStore, useToasts, useUndoToast } from '@koles/client';
import { MembersPanel } from './members.tsx';
import { SpaceIcon } from './spaces.tsx';
import { useShell } from './shell.tsx';

export const SETTINGS_PATH = '/settings';

type Policy = 'off' | 'request' | 'auto';
const POLICY: Record<Policy, string> = { off: 'Off — invite only', request: 'Ask to join — an admin approves', auto: 'Join instantly' };

/** The `core.join_request` snapshot (kernel `JoinRequestData`). */
interface JoinRequest {
  accountId: string;
  email: string;
  name: string;
  domain: string;
  status: 'pending' | 'approved' | 'declined';
  createdAt: string;
}

/** Join requests waiting in this space — owners and admins see them (the entity's audience); oldest first. */
export function useJoinRequests() {
  const all = useEntities<JoinRequest>('core.join_request');
  return useMemo(() => all.filter((e) => e.data.status === 'pending').toSorted((a, b) => a.data.createdAt.localeCompare(b.data.createdAt)), [all]);
}

/** A note that outlives the navigation to the new URL of a space that just became a team. */
const NOTICE_KEY = 'koles:settings-notice';

export function SpaceSettingsScreen() {
  const me = useMe();
  const { base } = useShell();
  const [notice] = useState(() => sessionStorage.getItem(NOTICE_KEY));
  useEffect(() => sessionStorage.removeItem(NOTICE_KEY), []); // shown once
  const manager = me.role === 'owner' || me.role === 'admin';
  const personal = me.tenant.kind === 'personal';
  return (
    <div className="h-full overflow-y-auto" data-testid="space-settings">
      <div className="mx-auto max-w-2xl p-6 text-sm">
        <header className="flex items-start gap-3 pb-4">
          <span className="[&>span]:size-10 [&>span]:rounded-lg [&>span]:text-[17px]">
            <SpaceIcon name={me.tenant.name} kind={me.tenant.kind} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h1 className="truncate text-[17px] font-semibold">{me.tenant.name}</h1>
              <span className="rounded bg-hover px-1.5 py-0.5 text-[11px] font-medium text-muted" data-testid="space-kind">
                {personal ? 'Personal · only you' : 'Team'}
              </span>
            </div>
            <div className="mt-0.5 font-mono text-[12px] text-muted">{base}</div>
            <div className="mt-1 text-[12.5px] text-muted">
              You’re here as {me.account.email} · {me.role[0]!.toUpperCase() + me.role.slice(1)}
            </div>
          </div>
        </header>
        {notice && (
          <p className="mb-3 rounded-md bg-emerald-50 px-3 py-2 text-[13px] text-emerald-800" data-testid="settings-notice">
            {notice}
          </p>
        )}
        {personal ? (
          <OnlyYou canConvert={me.role === 'owner'} />
        ) : (
          <>
            {manager && <JoinRequests />}
            <Section title={`Members · ${me.members.length}`} testId="settings-members">
              <MembersPanel />
            </Section>
            <Domains manager={manager} />
          </>
        )}
      </div>
    </div>
  );
}

function Section({ title, children, right, testId }: { title: string; children: ReactNode; right?: ReactNode; testId?: string }) {
  return (
    <section className="border-t border-line py-5" data-testid={testId}>
      <div className="mb-3 flex items-center gap-2">
        <h2 className="flex-1 text-[14px] font-semibold">{title}</h2>
        {right}
      </div>
      {children}
    </section>
  );
}

const btn = 'h-8 rounded-lg px-3 text-[13px] font-medium disabled:opacity-50';
const primary = `${btn} bg-accent text-on-accent hover:bg-accent-hover`;
const outline = `${btn} border border-line hover:bg-hover`;
const field = 'h-8 min-w-0 flex-1 rounded-lg border border-line bg-bg px-2.5 text-[13px] outline-none focus:border-accent';

/* ------------------------------------------------------------------ personal: only you, make it a team */

function OnlyYou({ canConvert }: { canConvert: boolean }) {
  const me = useMe();
  const store = useStore();
  const nav = useNavigate();
  const [form, setForm] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const convert = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await store.http<{ result: { slug: string; name: string } }>('POST', '/v1/commands/core.space.makeTeam', { input: { name: name.trim() } });
      sessionStorage.setItem(NOTICE_KEY, `${r.result.name} is now a team space — invite people below.`);
      await nav({ href: `${spacePath(r.result.slug)}${SETTINGS_PATH}` });
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <Section title="Only you" testId="only-you">
      <p className="text-[13px] text-muted">
        A personal space has exactly one member — you ({me.account.email}). No invites, no guests, no domains, no join requests. To work with others, turn it into a
        team: everything you have stays.
      </p>
      {canConvert &&
        (!form ? (
          <button type="button" onClick={() => setForm(true)} className={`${outline} mt-3`} data-testid="make-team">
            Make it a team…
          </button>
        ) : (
          <form
            className="mt-3 space-y-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (name.trim()) void convert();
            }}
          >
            <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Team name" maxLength={80} aria-label="Team name" className={`${field} w-full`} data-testid="make-team-name" />
            <p className="text-[12px] text-muted">One way: a team space can’t become personal again. Its address changes to the team’s name.</p>
            <div className="flex gap-2">
              <button type="submit" disabled={busy || !name.trim()} className={primary} data-testid="make-team-confirm">
                {busy ? 'Making…' : 'Make it a team'}
              </button>
              <button type="button" onClick={() => setForm(false)} className={`${btn} text-muted hover:bg-hover`}>
                Cancel
              </button>
            </div>
            {error && <p className="text-[12px] text-red-600">{error}</p>}
          </form>
        ))}
    </Section>
  );
}

/* ------------------------------------------------------------------ join requests */

function JoinRequests() {
  const requests = useJoinRequests();
  const me = useMe();
  const store = useStore();
  const undo = useUndoToast();
  if (!requests.length) return null;
  const decide = (id: string, command: 'core.join.approve' | 'core.join.decline', label: string) => {
    const h = store.runBatch([{ command, input: { id } }]);
    if (undo) undo.show(h.txId, label, h);
  };
  return (
    <Section
      title={`Join requests · ${requests.length}`}
      testId="join-requests"
      right={
        <span className="rounded-full bg-accent px-1.5 text-[11px] leading-4 font-semibold text-on-accent tabular-nums" data-testid="join-requests-badge">
          {requests.length}
        </span>
      }
    >
      <div className="space-y-1.5">
        {requests.map((r) => (
          <div key={r.id} className="flex items-center gap-2 rounded-lg border border-line px-3 py-2" data-testid="join-request" data-request={r.data.email}>
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13px] font-medium">{r.data.name}</div>
              <div className="truncate text-[12px] text-muted">
                {r.data.email} · via the @{r.data.domain} domain
              </div>
            </div>
            <button type="button" onClick={() => decide(r.id, 'core.join.decline', `Declined ${r.data.email}`)} className={`${btn} text-muted hover:bg-hover`} data-testid="decline-request">
              Decline
            </button>
            <button type="button" onClick={() => decide(r.id, 'core.join.approve', `${r.data.name} can now open ${me.tenant.name}`)} className={primary} data-testid="approve-request">
              Approve
            </button>
          </div>
        ))}
      </div>
    </Section>
  );
}

/* ------------------------------------------------------------------ domains */

function Domains({ manager }: { manager: boolean }) {
  const me = useMe();
  const store = useStore();
  const toasts = useToasts();
  const domains = me.domains ?? [];
  const [domain, setDomain] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // What this screen's commands changed, shown at once until the resync brings the space's own view of its domains (a new
  // `me.domains` retires the overlay; null = removed).
  const [overlay, setOverlay] = useState<{ base: typeof me.domains; map: Record<string, Policy | null> }>({ base: me.domains, map: {} });
  const local = overlay.base === me.domains ? overlay.map : {};
  const setLocal = (f: (l: Record<string, Policy | null>) => Record<string, Policy | null>) => setOverlay((o) => ({ base: me.domains, map: f(o.base === me.domains ? o.map : {}) }));
  const shown = domains.map((d) => ({ ...d, policy: local[d.domain] ?? d.policy })).filter((d) => local[d.domain] !== null);
  for (const [d, p] of Object.entries(local)) if (p && !domains.some((x) => x.domain === d)) shown.push({ domain: d, policy: p });

  const command = (name: string, input: Record<string, unknown>) => store.http<{ result: { domain: string; policy: Policy; was?: Policy } }>('POST', `/v1/commands/${name}`, { input });
  const toast = (text: string, undo?: () => Promise<unknown>) =>
    toasts?.show({ id: 'space-domains', text, testId: 'settings-toast', ttlMs: 8000, ...(undo ? { action: { label: 'Undo', run: () => void undo().catch((e: unknown) => toasts.show({ id: 'space-domains', text: (e as Error).message, testId: 'settings-toast' })) } } : {}) });

  const bind = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await command('core.domain.add', { domain });
      setLocal((l) => ({ ...l, [r.result.domain]: r.result.policy }));
      setDomain('');
      toast(`@${r.result.domain} bound · people ask to join, you approve`, async () => {
        await command('core.domain.remove', { domain: r.result.domain });
        setLocal((l) => ({ ...l, [r.result.domain]: null }));
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const setPolicy = async (d: string, policy: Policy) => {
    const r = await command('core.domain.setPolicy', { domain: d, policy });
    setLocal((l) => ({ ...l, [d]: policy }));
    const was = r.result.was ?? policy;
    toast(`@${d}: ${POLICY[policy]}`, async () => {
      await command('core.domain.setPolicy', { domain: d, policy: was });
      setLocal((l) => ({ ...l, [d]: was }));
    });
  };
  const remove = async (d: string) => {
    const r = await command('core.domain.remove', { domain: d });
    setLocal((l) => ({ ...l, [d]: null }));
    toast(`@${d} unbound`, async () => {
      await command('core.domain.add', { domain: d, policy: r.result.policy });
      setLocal((l) => ({ ...l, [d]: r.result.policy }));
    });
  };

  return (
    <Section title="Join by email domain" testId="settings-domains">
      <p className="mb-3 text-[12.5px] text-muted">
        People with an address on a bound domain find this space when they sign in. Binding a domain does not give the space control over their accounts.
      </p>
      <div className="space-y-1.5" data-testid="domains">
        {shown.map((d) => (
          <div key={d.domain} className="flex items-center gap-2 rounded-lg border border-line px-3 py-1.5" data-testid="domain-row" data-domain={d.domain}>
            <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]">@{d.domain}</span>
            <select
              disabled={!manager}
              value={d.policy}
              onChange={(e) => void setPolicy(d.domain, e.target.value as Policy).catch((err: unknown) => setError((err as Error).message))}
              aria-label={`Who gets in with an @${d.domain} address`}
              className="h-7 rounded-md border border-line bg-bg px-1.5 text-[12.5px] disabled:opacity-60"
              data-testid={`policy-${d.domain}`}
            >
              {(Object.keys(POLICY) as Policy[]).map((p) => (
                <option key={p} value={p}>
                  {POLICY[p]}
                </option>
              ))}
            </select>
            {manager && (
              <button type="button" onClick={() => void remove(d.domain).catch((err: unknown) => setError((err as Error).message))} className="rounded px-1.5 text-[12px] text-muted hover:bg-hover hover:text-red-700" aria-label={`Remove @${d.domain}`} data-testid="domain-remove">
                ✕
              </button>
            )}
          </div>
        ))}
        {!shown.length && <div className="text-[12.5px] text-muted">No domain bound — people join by invite only.</div>}
      </div>
      {manager && (
        <form
          className="mt-3 flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (domain.trim()) void bind();
          }}
        >
          <input
            value={domain}
            onChange={(e) => {
              setDomain(e.target.value);
              setError(null);
            }}
            placeholder={me.account.email.split('@')[1] ?? 'company.com'}
            aria-label="Domain to bind"
            className={`${field} font-mono`}
            data-testid="domain-input"
          />
          <button type="submit" disabled={busy || !domain.trim()} className={outline} data-testid="domain-add">
            Bind domain
          </button>
        </form>
      )}
      {error && (
        <p className="mt-1.5 text-[12px] text-red-600" data-testid="domain-error">
          {error}
        </p>
      )}
      <p className="mt-3 text-[11.5px] text-muted">
        ✓ Only a domain you have a verified address on; never a public one like gmail.com. Verifying a domain with DNS (managed accounts, SSO) comes later.
      </p>
    </Section>
  );
}
