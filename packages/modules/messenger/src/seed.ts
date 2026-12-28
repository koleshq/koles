/**
 * messenger — the dev demo (D46, `KOLES_SEED=1`: the dev and e2e servers): Acme gets #general (chat, from onEnable),
 * #product (threads: topics with replies, two of them titled), #launch (private, chat), #design (public — Maria is not in
 * it, to join), a DM Alex ↔ Maria — ~300 messages in all. Everything goes through the commands (the module's and the
 * core's `core.message.post`), each step idempotent by its command key, so the seed runs on every start of a dev server.
 * No message @-mentions anyone: the seed puts nothing into anyone's inbox.
 */
import { createHash } from 'node:crypto';
import { DEV, type Kernel } from '@koles/core';

/** A stable uuid for a seed name (v5-shaped), so a re-run finds the same objects. */
export function seedId(name: string): string {
  const h = createHash('sha1').update(`koles:messenger:${name}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16)}${h.slice(18, 20)}-${h.slice(20, 32)}`;
}

const GENERAL_LINES = [
  'Morning all — coffee machine on 3 is fixed.',
  'Reminder: all-hands moved to Thursday 4pm.',
  'Who has the projector adapter? The HDMI one.',
  'Welcome to the team, everyone who started this week!',
  'Lunch order goes out at 12:15 — reply here if you want in.',
  'The wifi in the east wing is flaky today, IT knows.',
  'Photos from Friday are in the shared drive.',
  'Quiet day, heads-down on the quarter plan.',
  'Parking lot B is closed tomorrow for repainting.',
  'Thanks for the birthday cake, it was great.',
  'Book club picks the next title on Monday.',
  'Heads up: the office closes at 3pm on Friday.',
];

const PRODUCT_TOPICS: Array<{ title?: string; text: string; replies: string[] }> = [
  { title: 'Pricing page v2', text: 'Draft of the new pricing page is up — three tiers, annual toggle on top. Thoughts?', replies: ['Annual toggle first makes sense.', 'Can we show the per-seat price bigger?', 'Legal wants the VAT line under the table.', 'Updated with both changes.', 'Looks good to me.'] },
  { title: 'Onboarding checklist', text: 'Proposal: a five-step checklist on the first screen after sign-in.', replies: ['Five feels like a lot — three?', 'Invite teammates should be step one.', 'Agree on three, the rest can be hints.', 'I will mock up the three-step version.'] },
  { text: 'The export to CSV drops the time zone on dates. Known issue?', replies: ['Yes, fix is in review.', 'Should ship with the next release.'] },
  { text: 'Customer interviews this week: 4 booked, 2 more pending.', replies: ['Can I sit in on Wednesday?', 'Sure, I will send the invite.', 'The interview guide is in the wiki.'] },
  { text: 'Idea: keyboard shortcut to jump to the last unread channel.', replies: ['Slack has Alt+Shift+Up for that.', 'Would love it.', 'Let us put it on the list for next cycle.'] },
  { text: 'Weekly metrics: activation up 4%, churn flat.', replies: ['Nice, what moved activation?', 'Mostly the new empty states.', 'Let us keep an eye on it for two more weeks.'] },
  { text: 'Do we still need the legacy settings page?', replies: ['Two big accounts still use it.', 'Then we keep it until they migrate.', 'I will reach out to both.'] },
  { text: 'Roadmap review moved to next Tuesday.', replies: ['Works for me.'] },
  { text: 'Search results feel slow on large workspaces.', replies: ['How large?', 'About 40k objects.', 'I will profile it tomorrow.', 'Found it — a missing index. Patch coming.'] },
  { text: 'Dark mode contrast on badges is too low.', replies: ['Which badges?', 'The count on the rail.', 'Bumped to the 600 shade, check again.', 'Much better now.'] },
];

const LAUNCH_LINES = [
  'Launch date locked: the 14th.',
  'Press kit is 80% done, screenshots missing.',
  'I will take the screenshots tomorrow morning.',
  'Status page is ready for the day.',
  'Support macros for the new plans are written.',
  'Can we do a dry run on the 12th?',
  'Yes — 10am, one hour.',
  'Billing migration tested on staging, all green.',
  'Emails to beta users scheduled for launch morning.',
  'Blog post needs one more review.',
];

const DM_LINES = [
  'Hey, got a minute for the pricing copy?',
  'Sure, what is up?',
  'The enterprise tier reads a bit stiff.',
  'Agreed — want to pair on it after lunch?',
  'Perfect, 2pm?',
  '2pm works.',
];

export async function seedMessenger(k: Kernel) {
  if (!k.moduleNames.includes('messenger')) return;
  const tenantId = DEV.acme;
  const run = async (step: string, actorId: string, command: string, input: Record<string, unknown>) =>
    (await k.execute({ tenantId, actorId, source: 'system', command, input, key: `seed:messenger:${step}` })).result as Record<string, unknown>;
  const { alex, maria } = DEV;

  const ch = async (step: string, actorId: string, input: Record<string, unknown>) => {
    const r = await run(step, actorId, 'messenger.channel.create', { id: seedId(step), discussionId: seedId(`${step}:discussion`), ...input }).catch(async (e: Error) => {
      // #general comes from onEnable with its own id
      if (!/exists already/.test(e.message)) throw e;
      return null;
    });
    return r ? (r as { id: string; discussionId: string }) : null;
  };
  const product = await ch('product', maria, { name: 'product', topic: 'What we build next and why', mode: 'threads', memberIds: [alex] });
  const launch = await ch('launch', alex, { name: 'launch', topic: 'Launch on the 14th', isPrivate: true, mode: 'chat', memberIds: [maria] });
  const design = await ch('design', alex, { name: 'design', topic: 'Critiques and references', mode: 'threads' });
  const dm = (await run('dm', alex, 'messenger.dm.open', { id: seedId('dm'), discussionId: seedId('dm:discussion'), memberIds: [maria] })) as { id: string; discussionId: string };

  // #general: from onEnable (Alex); Maria joins it
  const general = (await k.query({ tenantId, actorId: alex, command: 'messenger.channel.find', input: { name: 'general' } })) as { id: string; discussionId: string } | null;
  if (general) await run('general-join-maria', maria, 'messenger.channel.join', { id: general.id });

  const post = (step: string, actorId: string, discussionId: string, body: string, parentId?: string) =>
    run(step, actorId, 'core.message.post', { id: seedId(step), discussionId, body, ...(parentId ? { parentId } : {}) });
  const who = (i: number) => (i % 2 ? maria : alex);

  if (general) {
    for (let i = 0; i < 120; i++) {
      const line = GENERAL_LINES[i % GENERAL_LINES.length]!;
      await post(`general-${i}`, who(i + (i % 3 === 0 ? 1 : 0)), general.discussionId, i < GENERAL_LINES.length ? line : `${line} (${Math.floor(i / GENERAL_LINES.length) + 1})`);
    }
  }
  if (product) {
    // history first: older, quieter topics (the live ones below come on top of the list)
    for (let i = 0; i < 60; i++) await post(`product-old-${i}`, who(i), product.discussionId, `Backlog idea ${i + 1}: ${PRODUCT_TOPICS[i % PRODUCT_TOPICS.length]!.replies[0]}`);
    for (const [t, topic] of PRODUCT_TOPICS.entries()) {
      const root = seedId(`product-${t}`);
      await post(`product-${t}`, who(t), product.discussionId, topic.text);
      if (topic.title) await run(`product-${t}-title`, who(t), 'messenger.topic.setTitle', { id: seedId(`product-${t}-title`), channelId: product.id, messageId: root, title: topic.title });
      for (const [r, reply] of topic.replies.entries()) await post(`product-${t}-${r}`, who(t + r + 1), product.discussionId, reply, root);
    }
  }
  if (launch) for (const [i, line] of LAUNCH_LINES.entries()) await post(`launch-${i}`, who(i), launch.discussionId, line);
  if (design) for (let i = 0; i < 8; i++) await post(`design-${i}`, alex, design.discussionId, `Reference board ${i + 1}: calm monochrome with one accent.`);
  for (const [i, line] of DM_LINES.entries()) await post(`dm-${i}`, who(i), dm.discussionId, line);
  await run('status-maria', maria, 'messenger.status.set', { id: seedId('status-maria'), emoji: '🎧', text: 'Heads-down on pricing' });
}
