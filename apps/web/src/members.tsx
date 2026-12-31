/**
 * Members of a team space (ADR 0012, 0016 §8): who is in it and as what; owners and admins invite by email,
 * see and revoke pending invites, change a member's role (`core.member.setRole`, ADR 0019), remove members. Every
 * change is a core command (`/v1/commands/core.*`), and the member list refreshes itself when the server announces the change (resync). A name opens the person's profile (W2).
 * The same panel is the Members section of Space settings (`space-settings.tsx`, I1).
 *
 * K6 (ADR 0018 §5–6): the groups of the enabled modules (e.g. `crm.managers`) — who is in each, owners and admins add and remove people
 * (`core.group.add / remove`, with Undo; never a guest); and, for owners and admins, the sensitivity classes of fields —
 * declared by the modules, overridden here both ways (`core.field.setClass`, with Undo; the clients catch up within a minute).
 */
import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { Icon, hrefOf, useMe, useStore, useUndoToast, type FieldClass } from '@koles/client';
import { inputCls } from './login.tsx';
import { personPath } from './person.tsx';
import { usePaneAddress } from './workspace.tsx';
import { useShell } from './shell.tsx';

interface Pending {
  id: string;
  email: string;
  role: string;
  invitedBy: string;
  expiresAt: string;
}

const ROLE_HINT: Record<string, string> = { owner: 'everything, incl. modules', admin: 'like an owner', member: 'works in the space', guest: 'limited' };

export function MembersScreen() {
  const me = useMe();
  if (me.tenant.kind === 'personal') return <div className="p-8 text-sm text-zinc-500">A personal space has exactly one member — you.</div>;
  return (
    <div className="mx-auto max-w-2xl p-6 text-sm">
      <MembersPanel />
    </div>
  );
}

/** Members, leave, invite by email and the pending invites of a team space — a screen of its own and a section of Space settings. */
export function MembersPanel() {
  const me = useMe();
  const store = useStore();
  const nav = useNavigate();
  const { base } = useShell();
  const pane = usePaneAddress();
  const manager = me.role === 'owner' || me.role === 'admin';
  const [pending, setPending] = useState<Pending[]>([]);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'member' | 'admin' | 'guest'>('member');
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    if (!manager) return;
    setPending((await store.http<{ invites: Pending[] }>('GET', '/v1/space/invites')).invites);
  }, [manager, store]);
  // Pending invites live on the server only; re-read when the member list changes (an invite was accepted).
  useEffect(() => {
    // eslint-disable-next-line react/set-state-in-effect
    void refresh();
  }, [refresh, me.members.length]);

  const run = async (command: string, input: unknown, ok: string) => {
    setBusy(true);
    setNote(null);
    try {
      await store.http('POST', `/v1/commands/${command}`, { input });
      setNote({ ok: true, text: ok });
      await refresh();
      return true;
    } catch (e) {
      setNote({ ok: false, text: (e as Error).message });
      return false;
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-8">
      <section>
        <h2 className="mb-2 font-semibold">
          Members <span className="font-normal text-zinc-400">{me.members.length}</span>
        </h2>
        <ul className="divide-y divide-zinc-100 rounded-md border border-zinc-200 bg-white" data-testid="members">
          {me.members.map((m) => (
            <li key={m.id} className="flex items-center gap-3 px-3 py-2" data-testid="member-row" data-email={m.email}>
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium">
                  <a
                    href={hrefOf(base, personPath(m.id))}
                    className="hover:underline"
                    data-testid="member-open"
                    onClick={(e) => {
                      if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                      e.preventDefault();
                      if (pane) pane.go(personPath(m.id));
                      else void nav({ href: hrefOf(base, personPath(m.id)) });
                    }}
                  >
                    {m.name}
                  </a>{' '}
                  {m.id === me.account.id && <span className="text-xs font-normal text-zinc-500">you</span>}
                </div>
                <div className="truncate text-xs text-zinc-500">{m.email}</div>
              </div>
              {manager && m.id !== me.account.id && (m.role !== 'owner' || me.role === 'owner') ? (
                // ADR 0019 §1: a guest made a member sees what every member sees at once, and the other way round
                <select
                  value={m.role}
                  disabled={busy}
                  onChange={(e) => void run('core.member.setRole', { accountId: m.id, role: e.target.value }, `${m.email} is ${e.target.value === 'admin' ? 'an admin' : `a ${e.target.value}`} now`)}
                  title={ROLE_HINT[m.role]}
                  aria-label={`Role of ${m.name || m.email}`}
                  className="rounded-md border border-zinc-200 bg-white px-1.5 py-0.5 text-xs text-zinc-600"
                  data-testid="member-role-select"
                >
                  {(me.role === 'owner' ? ['owner', 'admin', 'member', 'guest'] : ['admin', 'member', 'guest']).map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="text-xs text-zinc-500" title={ROLE_HINT[m.role]} data-testid="member-role">
                  {m.role}
                </span>
              )}
              {manager && m.id !== me.account.id && (m.role !== 'owner' || me.role === 'owner') && (
                <button className="rounded px-2 py-0.5 text-xs text-zinc-400 hover:bg-red-50 hover:text-red-700" disabled={busy} onClick={() => void run('core.member.remove', { accountId: m.id }, `${m.email} removed`)} data-testid="member-remove">
                  Remove
                </button>
              )}
            </li>
          ))}
        </ul>
        {!me.demo && (
          <button
            className="mt-2 rounded px-2 py-1 text-xs text-zinc-500 hover:bg-zinc-100"
            disabled={busy}
            onClick={() =>
              void run('core.space.leave', {}, 'You left the space').then(async (ok) => {
                if (ok) await nav({ to: '/' });
              })
            }
            data-testid="space-leave"
          >
            Leave this space
          </button>
        )}
      </section>

      <GroupsSection />
      {manager && <FieldClassesSection />}

      {manager && (
        <section>
          <h2 className="mb-2 font-semibold">Invite by email</h2>
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (!email.trim()) return;
              void run('core.invite.create', { email: email.trim(), role }, `Invite sent to ${email.trim()}`).then((ok) => {
                if (ok) setEmail('');
              });
            }}
          >
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@company.com" className={inputCls} data-testid="invite-email" aria-label="Email to invite" />
            <select value={role} onChange={(e) => setRole(e.target.value as typeof role)} className="rounded-md border border-zinc-300 bg-white px-2 text-sm" data-testid="invite-role" aria-label="Role">
              <option value="member">member</option>
              <option value="admin">admin</option>
              <option value="guest">guest</option>
            </select>
            <button type="submit" disabled={busy || !email.trim()} className="shrink-0 rounded-md bg-primary px-3 text-sm font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50" data-testid="invite-send">
              Invite
            </button>
          </form>
          <p className="mt-1 text-xs text-zinc-400">The invite works only for that address, for 7 days.</p>

          <h3 className="mt-6 mb-2 font-medium text-zinc-600">
            Pending <span className="font-normal text-zinc-400">{pending.length}</span>
          </h3>
          {pending.length === 0 ? (
            <p className="text-xs text-zinc-400">No pending invites.</p>
          ) : (
            <ul className="divide-y divide-zinc-100 rounded-md border border-zinc-200 bg-white" data-testid="pending-invites">
              {pending.map((i) => (
                <li key={i.id} className="flex items-center gap-3 px-3 py-2" data-testid="pending-row" data-email={i.email}>
                  <div className="min-w-0 flex-1">
                    <div className="truncate">{i.email}</div>
                    <div className="text-xs text-zinc-400">
                      {i.role} · by {i.invitedBy} · until {new Date(i.expiresAt).toLocaleDateString()}
                    </div>
                  </div>
                  <button className="rounded px-2 py-0.5 text-xs text-zinc-400 hover:bg-red-50 hover:text-red-700" disabled={busy} onClick={() => void run('core.invite.revoke', { id: i.id }, `Invite to ${i.email} revoked`)} data-testid="invite-revoke">
                    Revoke
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      {note && (
        <p className={`text-sm ${note.ok ? 'text-emerald-700' : 'text-red-600'}`} data-testid="members-note">
          {note.text}
        </p>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ groups of modules (ADR 0018 §6) */

/** Groups of the enabled modules: members by name; owners and admins add a member (never a guest) or take one out, with Undo. */
function GroupsSection() {
  const me = useMe();
  const store = useStore();
  const undo = useUndoToast();
  const manager = me.role === 'owner' || me.role === 'admin';
  const groups = me.groups ?? [];
  if (!groups.length) return null;
  const nameOf = (id: string) => me.members.find((m) => m.id === id)?.name || me.members.find((m) => m.id === id)?.email || 'someone';
  const run = (command: 'core.group.add' | 'core.group.remove', group: string, accountId: string, label: string) => {
    const h = store.runBatch([{ command, input: { group, accountId } }]);
    if (undo) undo.show(h.txId, label, h);
  };
  return (
    <section data-testid="groups">
      <h2 className="mb-2 font-semibold">Groups</h2>
      <p className="mb-2 text-xs text-zinc-500">A module gives its group extra actions and lets it read the fields it keeps personal.</p>
      <ul className="space-y-3">
        {groups.map((g) => {
          const candidates = me.members.filter((m) => m.role !== 'guest' && !g.members.includes(m.id));
          return (
            <li key={g.name} className="rounded-md border border-zinc-200 bg-white px-3 py-2" data-testid="group" data-group={g.name}>
              <div className="flex items-baseline gap-2">
                <span className="font-medium">{g.name}</span>
                <span className="truncate text-xs text-zinc-400">{g.actions.join(', ')}</span>
              </div>
              <ul className="mt-1 flex flex-wrap gap-1.5">
                {g.members.length === 0 && <li className="text-xs text-zinc-400">Nobody yet.</li>}
                {g.members.map((id) => (
                  <li key={id} className="flex items-center gap-1 rounded-full bg-zinc-100 py-0.5 pr-1 pl-2 text-xs" data-testid="group-member" data-account={id}>
                    {nameOf(id)}
                    {manager && (
                      <button
                        className="rounded-full px-1 text-zinc-400 hover:bg-red-50 hover:text-red-700"
                        onClick={() => run('core.group.remove', g.name, id, `${nameOf(id)} left ${g.name}`)}
                        aria-label={`Remove ${nameOf(id)} from ${g.name}`}
                        data-testid="group-member-remove"
                      >
                        <Icon name="x" size={12} />
                      </button>
                    )}
                  </li>
                ))}
              </ul>
              {manager && candidates.length > 0 && (
                <select
                  className="mt-2 rounded-md border border-zinc-200 bg-white px-1.5 py-0.5 text-xs text-zinc-600"
                  value=""
                  onChange={(e) => {
                    if (e.target.value) run('core.group.add', g.name, e.target.value, `${nameOf(e.target.value)} is in ${g.name}`);
                  }}
                  aria-label={`Add to ${g.name}`}
                  data-testid="group-add"
                >
                  <option value="">Add a member…</option>
                  {candidates.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name || m.email}
                    </option>
                  ))}
                </select>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/* ------------------------------------------------------------------ field classes (ADR 0014, ADR 0018 §5) */

const CLASSES: readonly FieldClass[] = ['public', 'personal', 'restricted'];
const CLASS_HINT: Record<FieldClass, string> = {
  public: 'everyone who sees the object',
  personal: 'only the people the module names (the person, a group…)',
  restricted: 'never synced; read on request, every read audited',
};

/**
 * Owners and admins: the fields the modules keep above public and the fields overridden in this space, each with its class
 * now; any field of any type can be set. A change applies to reads at once and reaches every client within a minute.
 */
function FieldClassesSection() {
  const me = useMe();
  const store = useStore();
  const undo = useUndoToast();
  const [type, setType] = useState('');
  const [field, setField] = useState('');
  const [cls, setCls] = useState<FieldClass>('personal');
  const f = me.fields;
  if (!f) return null;
  const rows = new Map<string, { type: string; field: string; declared: FieldClass; current: FieldClass; pending: boolean }>();
  for (const t of f.types) for (const [name, c] of Object.entries(t.declared)) rows.set(`${t.type}.${name}`, { type: t.type, field: name, declared: c, current: c, pending: false });
  for (const o of f.overrides) {
    const key = `${o.type}.${o.field}`;
    const declared = rows.get(key)?.declared ?? 'public';
    rows.set(key, { type: o.type, field: o.field, declared, current: o.class, pending: o.pending });
  }
  const set = (t: string, name: string, c: FieldClass) => {
    const h = store.runBatch([{ command: 'core.field.setClass', input: { type: t, field: name, class: c } }]);
    if (undo) undo.show(h.txId, `${t}.${name} is ${c}`, h);
  };
  const list = [...rows.values()].toSorted((a, b) => `${a.type}.${a.field}`.localeCompare(`${b.type}.${b.field}`));
  return (
    <section data-testid="field-classes">
      <h2 className="mb-2 font-semibold">Field sensitivity</h2>
      <p className="mb-2 text-xs text-zinc-500">Who reads a field: public — {CLASS_HINT.public}; personal — {CLASS_HINT.personal}; restricted — {CLASS_HINT.restricted}.</p>
      {list.length === 0 ? (
        <p className="text-xs text-zinc-400">Every field is public.</p>
      ) : (
        <ul className="divide-y divide-zinc-100 rounded-md border border-zinc-200 bg-white" data-testid="field-class-rows">
          {list.map((r) => (
            <li key={`${r.type}.${r.field}`} className="flex items-center gap-3 px-3 py-1.5" data-testid="field-class-row" data-field={`${r.type}.${r.field}`} data-class={r.current}>
              <div className="min-w-0 flex-1 truncate">
                <span className="font-mono text-xs">{r.type}</span> · <span className="font-medium">{r.field}</span>
                {r.current !== r.declared && <span className="ml-2 text-xs text-zinc-400">module: {r.declared}</span>}
                {r.pending && <span className="ml-2 text-xs text-amber-600" data-testid="field-class-pending">updating clients…</span>}
              </div>
              <select
                value={r.current}
                onChange={(e) => set(r.type, r.field, e.target.value as FieldClass)}
                title={CLASS_HINT[r.current]}
                aria-label={`Class of ${r.type}.${r.field}`}
                className="rounded-md border border-zinc-200 bg-white px-1.5 py-0.5 text-xs text-zinc-600"
                data-testid="field-class-select"
              >
                {CLASSES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </li>
          ))}
        </ul>
      )}
      <form
        className="mt-2 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!type || !field.trim()) return;
          set(type, field.trim(), cls);
          setField('');
        }}
      >
        <select value={type} onChange={(e) => setType(e.target.value)} className="rounded-md border border-zinc-300 bg-white px-2 text-sm" aria-label="Entity type" data-testid="field-class-type">
          <option value="">Type…</option>
          {f.types.map((t) => (
            <option key={t.type} value={t.type}>
              {t.type}
            </option>
          ))}
        </select>
        <input value={field} onChange={(e) => setField(e.target.value)} placeholder="field" className={inputCls} aria-label="Field" data-testid="field-class-field" />
        <select value={cls} onChange={(e) => setCls(e.target.value as FieldClass)} className="rounded-md border border-zinc-300 bg-white px-2 text-sm" aria-label="Class" data-testid="field-class-class">
          {CLASSES.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
        <button type="submit" disabled={!type || !field.trim()} className="shrink-0 rounded-md bg-primary px-3 text-sm font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50" data-testid="field-class-set">
          Set
        </button>
      </form>
    </section>
  );
}
