/**
 * What a visitor of the demo finds (ADR 0029): a small company two weeks before it opens a bike rental. Plain data — the same for
 * everyone; `seed.ts` turns it into objects. Days are counted from the day the workspace is made, so the plan is always under way.
 *
 * People are named by a key; `you` is the visitor.
 */

export const COMPANY = 'Acorn Bikes';

export const PEOPLE = {
  // UTC all year for these two: the projects are made in their names, and a today of another zone would tell a visitor on which side of its
  // midnight that was
  maya: { name: 'Maya Chen', role: 'owner', zone: 'Atlantic/Reykjavik' },
  jonas: { name: 'Jonas Weber', role: 'admin', zone: 'Atlantic/Reykjavik' },
  priya: { name: 'Priya Nair', role: 'member', zone: 'Asia/Kolkata' },
  tomas: { name: 'Tomás Rivera', role: 'member', zone: 'Europe/Madrid' },
  elena: { name: 'Elena Petrova', role: 'member', zone: 'Europe/Belgrade' },
} as const;
export type Colleague = keyof typeof PEOPLE;
export type Who = Colleague | 'you';
export const VISITOR_NAME = 'Guest';

export interface Post {
  by: Colleague;
  /** Days before today, and the time of that day (UTC). */
  at: [day: number, time: string];
  text: string;
  title?: string;
  reactions?: Record<string, Colleague[]>;
  replies?: Array<Omit<Post, 'replies' | 'title'>>;
}

export interface Channel {
  name: string;
  topic: string;
  mode: 'threads' | 'chat';
  by: Colleague;
  posts: Post[];
}

export const CHANNELS: Channel[] = [
  {
    name: 'general',
    topic: 'Everyone in the space',
    mode: 'chat',
    by: 'maya',
    posts: [
      { by: 'maya', at: [6, '08:02'], text: 'Morning! Two and a half weeks to go. The plan lives in the **Spring launch** project — the timeline view shows what waits for what.', reactions: { '🚲': ['tomas', 'jonas', 'elena'] } },
      { by: 'tomas', at: [6, '08:15'], text: 'First truck with docking stations is on the road. Eight today, sixteen next week.' },
      { by: 'priya', at: [5, '09:30'], text: 'The bikes with the new decals look great in daylight. Photos after the shoot.', reactions: { '😍': ['elena', 'maya'] } },
      { by: 'jonas', at: [4, '13:05'], text: 'Rider app build 41 is on the test phones. Unlocking takes 1.8 s now, it was 4.' },
      { by: 'elena', at: [4, '13:11'], text: 'That is a number I can put in the press kit. Thank you!' },
      { by: 'maya', at: [3, '10:00'], text: 'Reminder: no meetings on Wednesday. Write things down instead — a thread is fine.', reactions: { '🙏': ['jonas', 'priya'] } },
      { by: 'tomas', at: [2, '15:42'], text: 'City hall signed the last permit. All 24 stations are legal now 🎉', reactions: { '🎉': ['maya', 'jonas', 'priya', 'elena'] } },
      { by: 'elena', at: [1, '09:20'], text: 'The local radio wants a five-minute interview next Thursday. Who is brave?' },
      { by: 'maya', at: [1, '09:26'], text: 'I will do it. Please send me three questions they will surely ask.' },
    ],
  },
  {
    name: 'product',
    topic: 'What we build next and why',
    mode: 'threads',
    by: 'jonas',
    posts: [
      {
        by: 'jonas', at: [5, '10:10'], title: 'What happens when a phone dies mid-ride?', text: 'A rider with an empty battery cannot end the ride in the app. Options:\n\n1. The dock ends the ride by itself\n2. A code on the dock that support can enter\n3. Both',
        replies: [
          { by: 'priya', at: [5, '10:31'], text: 'Both. The dock knows the bike is back, the app should only confirm it.' },
          { by: 'tomas', at: [5, '11:02'], text: 'Support will get the calls anyway, so the code has to exist on day one.' },
          { by: 'maya', at: [5, '12:20'], text: 'Agreed: the dock ends the ride, the code is the backup. Jonas, please make it two tasks.', reactions: { '👍': ['jonas', 'priya', 'tomas'] } },
        ],
      },
      {
        by: 'priya', at: [3, '14:00'], title: 'First-ride screen', text: 'Three steps before the first unlock: helmet, brakes, where to park. Testers skip anything longer.',
        replies: [
          { by: 'elena', at: [3, '14:18'], text: 'Can the parking step show the map? That is the question we get most.' },
          { by: 'priya', at: [3, '15:07'], text: 'Yes, added. It is in review now.' },
        ],
      },
      {
        by: 'maya', at: [1, '11:00'], title: 'Price for the first month', text: 'Proposal: unlocking is free until the end of the month, then 1 € per ride plus 0.15 € per minute.',
        replies: [
          { by: 'elena', at: [1, '11:12'], text: '"Free to unlock" fits on a poster. I like it.' },
          { by: 'jonas', at: [1, '11:45'], text: 'Easy on our side: the price is a setting, no new build.' },
        ],
      },
    ],
  },
  {
    name: 'launch',
    topic: 'Launch day: who, what, when',
    mode: 'chat',
    by: 'maya',
    posts: [
      { by: 'elena', at: [4, '08:40'], text: 'Landing page draft is up. The headline is short, the price is above the fold, and the map comes from the real stations.' },
      { by: 'maya', at: [4, '09:05'], text: 'Reads well. Legal wants the insurance note next to the price, not in the footer.' },
      { by: 'elena', at: [4, '09:09'], text: 'Moved.', reactions: { '✅': ['maya'] } },
      { by: 'tomas', at: [2, '16:10'], text: 'Fourteen of 24 stations are in the ground. Riverside waits for the electricity company.' },
      { by: 'jonas', at: [2, '16:30'], text: 'The soft launch needs at least 20. If Riverside slips, we start without it.' },
      { by: 'maya', at: [1, '08:15'], text: 'Fine with me. We decide at the go / no-go, and nobody works the weekend for it.', reactions: { '❤️': ['tomas', 'jonas', 'priya', 'elena'] } },
    ],
  },
  {
    name: 'design',
    topic: 'Screens, stickers and everything people see',
    mode: 'threads',
    by: 'priya',
    posts: [
      {
        by: 'priya', at: [6, '12:00'], title: 'Decals: green or orange?', text: 'Orange is easier to spot in traffic, green is the brand. I printed both on one bike.',
        replies: [
          { by: 'tomas', at: [6, '12:24'], text: 'From across the street I only saw the orange one.' },
          { by: 'maya', at: [6, '13:00'], text: 'Orange on the frame, green on the basket. Done?' },
          { by: 'priya', at: [6, '13:02'], text: 'Done.', reactions: { '🧡': ['maya', 'tomas'] } },
        ],
      },
      { by: 'priya', at: [2, '09:45'], title: 'Station sign', text: 'The sign has to work without a phone: name, map, and a phone number big enough to read in the rain.' },
    ],
  },
  {
    name: 'support',
    topic: 'Questions from riders and answers we agreed on',
    mode: 'chat',
    by: 'tomas',
    posts: [
      { by: 'tomas', at: [3, '08:30'], text: 'Collected from the test group: "How do I pause a ride?", "Can my son ride?", "What if it rains?"' },
      { by: 'elena', at: [3, '08:52'], text: 'I turn the answers into the FAQ on the landing page. Riders have to be 16 or older.' },
      { by: 'tomas', at: [1, '14:20'], text: 'Phone line is tested. Two people per shift in the launch week.' },
    ],
  },
];

/** A direct message to the visitor: what there is to try. */
export const WELCOME: string[] = [
  'Hi, and welcome! This is a workspace of your own: nobody else can see what you write here, and I am part of the story, not a person.',
  'A few things to try:\n\n- open **Spring launch → Timeline** and drag a task to another day\n- write in #general, answer in a thread, add a reaction\n- turn a message into a task from its menu\n- press **Ctrl K** (⌘ K on a Mac) and type a few letters',
  'Everything is wiped on a schedule, so there is nothing to break. Have fun!',
];

/** Written last, by their authors: what is new for the visitor. `@you` becomes their name and a mention. */
export const FRESH: Array<{ channel: string; by: Colleague; text: string }> = [
  { channel: 'general', by: 'jonas', text: 'Build 42 is out: the first-ride screen is in. Please try it once before lunch.' },
  { channel: 'launch', by: 'maya', text: '@you could you look at the support training plan? It is assigned to you, and the soft launch waits for it.' },
];

export type Status = 'Backlog' | 'To do' | 'In progress' | 'In review' | 'Done' | 'Todo' | 'QA';

export interface Task {
  /** A name for `parent` and `BLOCKS`. */
  is: string;
  title: string;
  text?: string;
  status: Status;
  who?: Who;
  by?: Colleague;
  priority?: 'urgent' | 'high' | 'medium' | 'low';
  labels?: string[];
  /** First and last day of the bar on the timeline, from today. One number: a point. */
  days?: [start: number, due: number] | [due: number];
  milestone?: true;
  parent?: string;
  /** Development projects. */
  type?: 'epic' | 'story' | 'bug' | 'spike';
  points?: 1 | 2 | 3 | 5 | 8;
  /** 0 — the running cycle, 1 — the next one. */
  cycle?: 0 | 1;
  comments?: Array<Pick<Post, 'by' | 'at' | 'text'>>;
}

export interface Project {
  is: string;
  name: string;
  key: string;
  preset: 'team' | 'development';
  by: Colleague;
  tasks: Task[];
}

export const PROJECTS: Project[] = [
  {
    is: 'launch',
    name: 'Spring launch',
    key: 'LAUNCH',
    preset: 'team',
    by: 'maya',
    tasks: [
      { is: 'cities', title: 'Choose the districts for the first 24 stations', status: 'Done', who: 'maya', days: [-30, -25], labels: ['operations'] },
      { is: 'contracts', title: 'Sign the contracts for the docking stations', status: 'Done', who: 'tomas', days: [-25, -14], labels: ['operations'], priority: 'high' },
      { is: 'brand', title: 'Decals and colours for the bikes', status: 'Done', who: 'priya', days: [-20, -7], labels: ['design'] },
      { is: 'landing', title: 'Landing page', text: 'One page: the price, the map of the stations, the answers to the common questions.\n\nThe insurance note stands next to the price.', status: 'In review', who: 'elena', days: [-9, 2], labels: ['marketing'], priority: 'high', comments: [{ by: 'priya', at: [1, '10:05'], text: 'The map is too dark on phones in sunlight. I will send a lighter one today.' }, { by: 'elena', at: [1, '10:12'], text: 'Then I wait with the release until it is in.' }] },
      { is: 'landing-copy', title: 'Write the copy', status: 'Done', who: 'elena', parent: 'landing', days: [-9, -5] },
      { is: 'landing-faq', title: 'Answers to the common questions', status: 'In progress', who: 'you', parent: 'landing', days: [-1, 2] },
      { is: 'photos', title: 'Photo shoot with the first ten bikes', status: 'In progress', who: 'priya', days: [-1, 1], labels: ['design'] },
      { is: 'stations', title: 'Install 24 docking stations', text: '14 of 24 are ready. Riverside waits for the electricity company.', status: 'In progress', who: 'tomas', days: [-6, 8], labels: ['operations'], priority: 'urgent' },
      { is: 'training', title: 'Train the support team', text: 'Two half-days: how a ride ends, refunds, what to say when a dock does not answer.', status: 'To do', who: 'you', days: [2, 6], labels: ['support'], priority: 'high', comments: [{ by: 'tomas', at: [1, '14:31'], text: 'The questions of the test group are in #support. They make a good first exercise.' }] },
      { is: 'press', title: 'Press kit and the list of journalists', status: 'To do', who: 'elena', days: [3, 8], labels: ['marketing'], priority: 'medium' },
      { is: 'shifts', title: 'Shifts for the launch week', status: 'To do', who: 'tomas', days: [7, 9], labels: ['support'] },
      { is: 'soft', title: 'Soft launch with 200 riders', status: 'To do', who: 'jonas', days: [9, 13], labels: ['operations'], priority: 'high' },
      { is: 'gonogo', title: 'Go / no-go', status: 'To do', who: 'maya', days: [14], milestone: true },
      { is: 'public', title: 'Public launch', status: 'To do', who: 'maya', days: [18], milestone: true, priority: 'urgent' },
      { is: 'party', title: 'A place for the launch party', status: 'Backlog', priority: 'low' },
    ],
  },
  {
    is: 'app',
    name: 'Rider app',
    key: 'APP',
    preset: 'development',
    by: 'jonas',
    tasks: [
      { is: 'ride', title: 'Start and end a ride', text: 'From standing in front of a bike to walking away from it.', status: 'In progress', who: 'jonas', type: 'epic' },
      { is: 'unlock', title: 'Unlock a bike with its code', status: 'Done', who: 'jonas', parent: 'ride', type: 'story', points: 5, cycle: 0 },
      { is: 'first-ride', title: 'First-ride screen: helmet, brakes, where to park', status: 'In review', who: 'priya', parent: 'ride', type: 'story', points: 3, cycle: 0, comments: [{ by: 'jonas', at: [1, '16:40'], text: 'Works on both test phones. One question about the map: should it open at the nearest station?' }] },
      { is: 'dock-ends', title: 'The dock ends the ride when the bike is back', status: 'In progress', who: 'jonas', parent: 'ride', type: 'story', points: 5, cycle: 0, priority: 'high' },
      { is: 'support-code', title: 'A code support can enter to end a ride', status: 'Todo', who: 'you', parent: 'ride', type: 'story', points: 3, cycle: 1 },
      { is: 'map-bug', title: 'The map jumps back to the city centre after a ride', status: 'QA', who: 'jonas', type: 'bug', points: 2, cycle: 0, priority: 'medium' },
      { is: 'offline', title: 'What works without a connection?', status: 'Todo', type: 'spike', points: 2, cycle: 1 },
      { is: 'receipt', title: 'Receipt by email after a ride', status: 'Todo', who: 'priya', type: 'story', points: 3, cycle: 1, priority: 'low' },
    ],
  },
];

/** The first has to be done before the second. */
export const BLOCKS: Array<[string, string]> = [
  ['contracts', 'stations'],
  ['photos', 'press'],
  ['stations', 'soft'],
  ['training', 'soft'],
  ['soft', 'gonogo'],
  ['gonogo', 'public'],
];

export const STATUSES: Array<{ who: Colleague; emoji: string; text: string }> = [
  { who: 'tomas', emoji: '🚚', text: 'Installing stations' },
  { who: 'priya', emoji: '📷', text: 'At the photo shoot' },
];
