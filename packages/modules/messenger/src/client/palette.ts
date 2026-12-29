/**
 * What the messenger puts into the command palette (ADR 0016 §3): Go to each channel the person is in, Browse channels,
 * New channel and New message (the dialogs of the module's screen). `openEntity` gives any object of the conversation an
 * address — a channel, its discussion (an inbox item opens it) or one of its messages (a search hit): `go/<id>`, which the
 * screen resolves against the store (the channel, or the topic in a `threads` channel).
 */
import type { OpenEntityNav, PaletteItem, PaletteSource } from '@koles/client';
import { CHANNEL, type ChannelData } from '../shared.ts';
import { channelPath } from './model.ts';
import { dialogRequest } from './requests.ts';
import { dataOf } from './snapshot.ts';

export const palette: PaletteSource = (ctx) => {
  const items: PaletteItem[] = [
    { id: 'messenger.decisions', title: 'Decisions', group: 'navigation', icon: 'decision', hint: 'Messages', keywords: ['decision log', 'decided', 'journal'], run: (c) => c.navigate('/m/messenger/decisions') },
    { id: 'messenger.browse', title: 'Browse channels', group: 'navigation', icon: 'hash', hint: 'Messages', keywords: ['channels', 'join', 'messages'], run: (c) => c.navigate('/m/messenger/browse') },
    {
      id: 'messenger.new.channel',
      title: 'New channel',
      group: 'commands',
      icon: 'hash',
      hint: 'Messages',
      command: 'messenger.channel.create',
      keywords: ['create channel', 'messages'],
      run: (c) => {
        c.navigate('/m/messenger');
        dialogRequest.open('channel');
      },
    },
    {
      id: 'messenger.new.dm',
      title: 'New message',
      group: 'commands',
      icon: 'mail',
      hint: 'Messages',
      command: 'messenger.dm.open',
      keywords: ['direct message', 'dm', 'write to'],
      run: (c) => {
        c.navigate('/m/messenger');
        dialogRequest.open('dm');
      },
    },
  ];
  for (const e of ctx.entities(CHANNEL)) {
    const d = dataOf<ChannelData>(e);
    if (d.kind !== 'channel' || d.archived) continue;
    items.push({ id: `messenger.go.${e.id}`, title: `Go to #${d.name}`, group: 'navigation', icon: d.isPrivate ? 'lock' : 'hash', hint: 'Messages', keywords: ['channel', d.name ?? '', d.topic], run: (c) => c.navigate(`/m/messenger/${channelPath(e.id)}`) });
  }
  return items;
};

export function openEntity(id: string, nav: OpenEntityNav) {
  nav.navigate(`go/${id}`);
}
