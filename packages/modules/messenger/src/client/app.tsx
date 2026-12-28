/**
 * The messenger's screen: the routes under `/m/messenger/…` (read through `useModulePath`, ADR 0017 §3 — a tab of a pane,
 * W1) and the dialogs. `go/<id>` opens any object of a conversation — a channel, its discussion (an inbox item), a message
 * (a search hit): the channel, or the topic of a `threads` channel; a decision — its log, at it. `decisions` — the decision log
 * of a channel, a project or everything the person sees (M2). `o/<discussionId>` — the discussion of another module's object
 * (the Objects section, D31).
 */
import { useEffect, useMemo, useState } from 'react';
import { useModulePath, usePaneFocused, useStore, type ClientEntity, type MessageData } from '@koles/client';
import { ChannelScreen } from './channel.tsx';
import { TopicScreen } from './topic.tsx';
import { BrowseScreen, NewChannelDialog, NewDmDialog } from './new-channel.tsx';
import { DecisionsScreen } from './decisions.tsx';
import { ObjectScreen } from './objects.tsx';
import { channelPath, decisionsPath, route, sidebarOrder, topicPath, useChannels } from './model.ts';
import { DECISION, type DecisionData } from '../shared.ts';
import { dialogRequest } from './requests.ts';
import { dataOf } from './snapshot.ts';

function Missing({ text }: { text: string }) {
  return (
    <div className="flex h-full items-center justify-center p-8 text-[13px] text-zinc-400" data-testid="messenger-missing">
      {text}
    </div>
  );
}

export function MessengerApp() {
  const path = useModulePath();
  const store = useStore();
  const channels = useChannels();
  const r = useMemo(() => route(path.segments), [path.segments]);
  // the dialogs open over the focused pane's screen only (two panes of Messages would draw them twice)
  const dialog = dialogRequest.use();
  const focused = usePaneFocused();

  // an object not in the store yet (a search hit on an old message): read it by id (the same read rule as a page)
  const [fetched, setFetched] = useState<{ id: string; entity: ClientEntity | null } | null>(null);
  const goId = r.kind === 'go' ? r.id : null;
  const known = goId ? channels.byId.has(goId) || channels.byDiscussion.has(goId) || !!store.visible().get(goId) : true;
  useEffect(() => {
    const ac = new AbortController();
    if (goId && !known) {
      store
        .http<{ entity: ClientEntity }>('GET', `/v1/entities/${goId}`, undefined, { signal: ac.signal })
        .then((x) => setFetched({ id: goId, entity: x.entity }))
        .catch(() => {
          if (!ac.signal.aborted) setFetched({ id: goId, entity: null });
        });
    }
    return () => ac.abort();
  }, [goId, known, store]);

  // where an address that is not a place leads: home → the first conversation; go/<id> → its channel, or the topic of a
  // `threads` channel, with the message to scroll to (`?m=`)
  const redirect = useMemo(() => {
    if (r.kind === 'home') {
      const { starred, channels: mine, dms } = sidebarOrder(channels.all);
      const first = starred[0] ?? mine[0] ?? dms[0];
      return first ? channelPath(first.id) : null;
    }
    if (r.kind !== 'go') return null;
    const direct = channels.byId.get(r.id) ?? channels.byDiscussion.get(r.id);
    if (direct) return channelPath(direct.id);
    const e = store.visible().get(r.id) ?? (fetched?.id === r.id ? fetched.entity : null);
    if (e?.type === DECISION) return decisionsPath({ channel: dataOf<DecisionData>(e).channelId, d: e.id });
    const m = e?.type === 'core.message' ? (e.data as unknown as MessageData) : null;
    const c = m?.discussionId ? channels.byDiscussion.get(m.discussionId) : undefined;
    if (!c) return null;
    return c.kind === 'channel' && c.mode === 'threads' ? topicPath(c.id, m!.parentId ?? r.id, r.id) : channelPath(c.id, r.id);
  }, [r, channels, store, fetched]);
  useEffect(() => {
    if (redirect !== null) path.navigate(redirect, { replace: true });
  }, [redirect, path]);

  let screen;
  if (r.kind === 'channel') {
    const c = channels.byId.get(r.id);
    screen = c ? <ChannelScreen key={c.id} channel={c} focus={path.search.m} /> : <Missing text="This conversation is not available." />;
  } else if (r.kind === 'topic') {
    const c = channels.byId.get(r.id);
    screen = c ? <TopicScreen key={`${c.id}:${r.rootId}`} channel={c} rootId={r.rootId} focus={path.search.m} /> : <Missing text="This conversation is not available." />;
  } else if (r.kind === 'browse') screen = <BrowseScreen />;
  else if (r.kind === 'decisions') screen = <DecisionsScreen key={`${path.search.channel ?? ''}:${path.search.project ?? ''}`} channelId={path.search.channel} projectId={path.search.project} focus={path.search.d} />;
  else if (r.kind === 'object') screen = <ObjectScreen key={r.id} discussionId={r.id} />;
  else if (r.kind === 'go') screen = <Missing text={redirect || !known || fetched?.id !== r.id ? 'Opening…' : 'This is not available here.'} />;
  else if (r.kind === 'unknown') screen = <Missing text="Nothing here." />;
  else
    screen = (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-8 text-center text-[13px] text-zinc-500" data-testid="messenger-home-empty">
        <div className="text-[15px] font-semibold text-zinc-800">No conversations yet</div>
        <a href={path.href('browse')} onClick={(e) => {
            e.preventDefault();
            path.navigate('browse');
          }} className="text-indigo-700 hover:underline">
          Browse channels
        </a>
      </div>
    );

  return (
    <div className="h-full min-h-0" data-testid="messenger">
      {screen}
      {focused && dialog === 'channel' && <NewChannelDialog onClose={() => dialogRequest.close()} />}
      {focused && dialog === 'dm' && <NewDmDialog onClose={() => dialogRequest.close()} />}
    </div>
  );
}
