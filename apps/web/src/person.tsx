/**
 * A person's profile (W2, prototype `views/PersonView.tsx`): a screen of the shell at `/people/<accountId>` — a tab
 * like any other (it opens in the focused pane, splits, drags). Name, email, role in this space, their local time and
 * zone, then the **`personSections`** of the enabled modules (ADR 0018 §7; tasks — their open tasks): a disabled module's
 * section is not drawn, a section that throws is isolated (`SlotBoundary`) and the profile goes on.
 *
 * Opened from an @-mention in a message (the slots host's `person`), the palette (⌘K → People), the members list and the
 * profile menu (your own).
 */
import { useEffect, useState } from 'react';
import { SlotBoundary, browserTimeZone, personColours, useMe, useSlots, type Me } from '@koles/client';
import { usePaneAddress } from './workspace.tsx';

/** The address of a profile inside the space. */
export const personPath = (accountId: string) => `/people/${encodeURIComponent(accountId)}`;

const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('') || '?';

export function Avatar({ id, name, size = 24 }: { id: string; name: string; size?: number }) {
  return (
    <span
      aria-hidden="true"
      className="inline-grid shrink-0 place-items-center rounded-full font-semibold"
      style={{ ...personColours(id), width: size, height: size, fontSize: Math.round(size * 0.4) }}
    >
      {initials(name)}
    </span>
  );
}

/** Local time of a zone, `14:05`, and its offset from the viewer's (`+2 h`); null for an unknown zone. */
export function localTime(zone: string, now: Date, viewerZone?: string): { time: string; offset: string } | null {
  try {
    const time = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit' }).format(now);
    const minutes = (z: string | undefined) => {
      const parts = new Intl.DateTimeFormat('en-US', { timeZone: z, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(now);
      const v = (t: string) => Number(parts.find((p) => p.type === t)?.value);
      return Date.UTC(v('year'), v('month') - 1, v('day'), v('hour'), v('minute')) / 60_000;
    };
    const d = minutes(zone) - minutes(viewerZone);
    const h = Math.round((d / 60) * 10) / 10;
    return { time, offset: d === 0 ? 'same time as you' : `${h > 0 ? '+' : ''}${h} h from you` };
  } catch {
    return null;
  }
}

function useNow(everyMs = 30_000) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}

const ROLE: Record<Me['role'], string> = { owner: 'Owner', admin: 'Admin', member: 'Member', guest: 'Guest' };

/** The shell's screen `people/:id`. */
export function PersonScreen() {
  const at = usePaneAddress();
  const id = at?.segments[1] ?? '';
  return <PersonView accountId={id} />;
}

export function PersonView({ accountId }: { accountId: string }) {
  const me = useMe();
  const host = useSlots();
  const now = useNow();
  const p = me.members.find((m) => m.id === accountId);
  if (!p)
    return (
      <div className="p-8 text-sm text-zinc-500" data-testid="person-missing">
        This person is not a member of {me.tenant.name}.
      </div>
    );
  const viewerZone = me.account.timeZone ?? browserTimeZone() ?? 'UTC';
  const zone = p.timeZone ?? (p.id === me.account.id ? viewerZone : null);
  const t = zone ? localTime(zone, now, viewerZone) : null;
  return (
    <div className="h-full overflow-y-auto" data-testid="person" data-person={p.id}>
      <div className="mx-auto max-w-2xl px-6 py-8">
        <div className="flex items-center gap-4">
          <Avatar id={p.id} name={p.name} size={56} />
          <div className="min-w-0">
            <h1 className="truncate text-[20px] font-semibold text-zinc-900" data-testid="person-name">
              {p.name} {p.id === me.account.id && <span className="text-[13px] font-normal text-zinc-500">(you)</span>}
            </h1>
            <div className="truncate text-[13px] text-zinc-500">
              <a href={`mailto:${p.email}`} className="hover:underline" data-testid="person-email">
                {p.email}
              </a>
            </div>
          </div>
        </div>
        <dl className="mt-5 grid grid-cols-[8rem_1fr] gap-y-1.5 text-[13px]">
          <dt className="text-zinc-500">Role in {me.tenant.name}</dt>
          <dd className="text-zinc-900" data-testid="person-role">
            {ROLE[p.role]}
          </dd>
          <dt className="text-zinc-500">Local time</dt>
          <dd className="text-zinc-900" data-testid="person-time">
            {t && zone ? (
              <>
                {t.time} <span className="text-zinc-500">· {zone.replaceAll('_', ' ')} · {t.offset}</span>
              </>
            ) : (
              <span className="text-zinc-500">Time zone not known yet</span>
            )}
          </dd>
        </dl>
        {host.slots.personSections.map(({ module, Section }) => (
          <section key={module} className="mt-8" data-testid="person-section" data-module={module}>
            <SlotBoundary slot="personSections" module={module}>
              <Section accountId={p.id} />
            </SlotBoundary>
          </section>
        ))}
      </div>
    </div>
  );
}
