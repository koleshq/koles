/**
 * The messenger's section of a person's profile (`personSections`, ADR 0018 §7; prototype `PersonView`): their status line
 * and “Message” — the DM with them, opened (or started) at once. On your own profile: set or clear your status line (M4:
 * presets, out of office, when it clears — `status.tsx`); the profile menu's “Your profile” leads here.
 */
import { Icon, useMe, useSlots, useStore } from '@koles/client';
import { AWAY_EMOJI } from '../shared.ts';
import { useChannels, useStatuses } from './model.ts';
import { StatusEditor, useStatusLine } from './status.tsx';

export function PersonMessenger({ accountId }: { accountId: string }) {
  const me = useMe();
  const store = useStore();
  const host = useSlots();
  const { all } = useChannels();
  const status = useStatuses().get(accountId);
  const line = useStatusLine(status);
  const self = accountId === me.account.id;
  const canDm = me.commands.some((c) => c.name === 'messenger.dm.open');
  const message = () => {
    const pair = [me.account.id, accountId].toSorted().join();
    const dm = all.find((c) => c.kind === 'dm' && c.memberIds.join() === pair);
    const id = dm?.id ?? crypto.randomUUID();
    if (!dm) store.run('messenger.dm.open', { id, discussionId: crypto.randomUUID(), memberIds: [accountId] });
    host.open(id);
  };
  return (
    <div data-testid="person-messenger">
      <h2 className="mb-2 text-[13px] font-semibold text-zinc-900">Messages</h2>
      {status ? (
        <div className={`mb-3 text-[13px] ${status.away ? 'font-medium text-amber-800' : 'text-zinc-700'}`} data-testid="person-status" data-away={status.away || undefined}>
          {status.away ? AWAY_EMOJI : status.emoji} {line}
        </div>
      ) : (
        !self && <div className="mb-3 text-[12.5px] text-zinc-400">No status set.</div>
      )}
      {self ? (
        <StatusEditor key={status?.updatedAt ?? 'none'} current={status} />
      ) : (
        canDm && (
          <button type="button" onClick={message} className="rounded-md bg-primary px-3 py-1.5 text-[13px] font-medium text-on-primary hover:bg-primary-hover" data-testid="person-message">
            <Icon name="mail" size={14} /> Message
          </button>
        )
      )}
    </div>
  );
}
