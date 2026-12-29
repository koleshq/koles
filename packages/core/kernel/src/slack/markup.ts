/**
 * Slack's message formats → the markup of a Koles message (ADR 0018 §2). Used by incoming webhooks and by the import (ADR 0027).
 *
 *   mrkdwn       `*bold*` → `**bold**`, `~strike~` → `~~strike~~`, `_italic_`, `code` and fences as they are,
 *                `<https://…|label>` → `[label](https://…)`, `<@U…>`, `<#C…|name>`, `<!here>`, `<!date^…|text>`, `&lt;` → `<`
 *   blocks       header, section (text, fields), context, divider, image, rich_text (sections, lists, quotes, code), actions
 *                (buttons that open an address), markdown, video. A block of any other type is named in `skipped`.
 *   attachments  pretext, title, text, fields, footer, blocks; else the fallback
 *
 * Everything here comes from strangers. The result is text for the message renderer, which draws only safe links and no HTML.
 */
export interface Refs {
  /** A mentioned person: what to write for them. Absent or null — the id's label, else the id. */
  user?: (id: string, label?: string) => string | null | undefined;
  channel?: (id: string, label?: string) => string | null | undefined;
  /** Every web address the text links to, as it was written. */
  onLink?: (url: string) => void;
}

const unescape = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
/** Line breaks at the ends, taken off by hand: `/\n+$/` starts again at every one of them and is quadratic on a long run. */
function trimLines(s: string): string {
  let [from, to] = [0, s.length];
  while (from < to && s[from] === '\n') from++;
  while (to > from && s[to - 1] === '\n') to--;
  return s.slice(from, to);
}
/** An address inside `(…)` of a Markdown link: what would end it is encoded. `encodeURIComponent` leaves brackets as they are. */
export const linkAddress = (url: string) => url.replace(/[\s()<>]/g, (c) => encodeURIComponent(c).replace(/[()]/g, (b) => (b === '(' ? '%28' : '%29')));
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/** A Markdown link the renderer reads: no spaces or closing brackets in the address, no brackets in the label. */
function link(url: string, label: string | undefined, refs: Refs): string {
  if (!/^(?:https?:\/\/|mailto:)/i.test(url)) return label ? unescape(label) : unescape(url);
  const href = linkAddress(unescape(url));
  if (/^https?:/i.test(href)) refs.onLink?.(unescape(url));
  const text = oneLine(unescape(label ?? '')).replace(/\[/g, '(').replace(/\]/g, ')');
  const bare = href.replace(/^mailto:/i, '');
  if (!text || text === unescape(url) || text === bare) return bare;
  return `[${text}](${href})`;
}

/** `<…>` of mrkdwn: a link, a person, a channel, a command. */
function token(inner: string, refs: Refs): string {
  const bar = inner.indexOf('|');
  const head = bar < 0 ? inner : inner.slice(0, bar);
  const label = bar < 0 ? undefined : inner.slice(bar + 1);
  if (head.startsWith('@')) return `@${refs.user?.(head.slice(1), label) ?? (label ? unescape(label).replace(/^@/, '') : head.slice(1))}`;
  if (head.startsWith('#')) return `#${refs.channel?.(head.slice(1), label) ?? (label ? unescape(label) : head.slice(1))}`;
  if (head.startsWith('!')) {
    if (/^!(?:here|channel|everyone)$/.test(head)) return `@${head.slice(1)}`;
    return label ? unescape(label) : `@${head.slice(1).split('^')[0]}`;
  }
  return link(head, label, refs);
}

/** Slack's `*bold*` and `~strike~` stand at the edge of a word; ours are doubled. */
const styles = (s: string) =>
  s.replace(/(^|[^\w*])\*(?=[^\s*])([^*\n]*[^\s*])\*(?![\w*])/g, '$1**$2**').replace(/(^|[^\w~])~(?=[^\s~])([^~\n]*[^\s~])~(?![\w~])/g, '$1~~$2~~');

/** Keeps `<…>` tokens out of the way of the styles: `*<https://a_b*c|x>*`. */
function inline(s: string, refs: Refs): string {
  const held: string[] = [];
  const text = s.replace(/<([^<>\n]+)>/g, (_, inner: string) => `\u0000${held.push(token(inner, refs)) - 1}\u0000`);
  // oxlint-disable-next-line no-control-regex -- the mark is a character no message has: it is stripped first
  return unescape(styles(text)).replace(/\u0000(\d+)\u0000/g, (_, i: string) => held[Number(i)] ?? '');
}

export function mrkdwn(text: string, refs: Refs = {}): string {
  const out: string[] = [];
  let end = ''; // the last character so far
  const push = (s: string) => {
    out.push(s);
    end = s.at(-1) ?? end;
  };
  // code is taken as it is: only its entities and addresses are undone. A fence stands on lines of its own for our renderer.
  for (const part of text.replaceAll('\u0000', '').replace(/\r\n?/g, '\n').split(/(```[\s\S]*?```|`[^`\n]+`)/)) {
    if (part.startsWith('```') && part.length >= 6) {
      const code = plainTokens(part.slice(3, -3)).replace(/^\n|\n$/g, '');
      push(`${end && end !== '\n' ? '\n' : ''}\`\`\`\n${code}\n\`\`\`\n`);
    } else if (/^`[^`\n]+`$/.test(part)) push(plainTokens(part));
    else push(out.at(-1)?.endsWith('```\n') ? inline(part, refs).replace(/^\n/, '') : inline(part, refs));
  }
  return trimLines(out.join(''));
}

const plainTokens = (s: string) => unescape(s.replace(/<([^<>|\n]+)(?:\|([^<>\n]*))?>/g, (_, url: string, label?: string) => label || url));

/* ------------------------------------------------------------------ blocks */

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {});
const list = (v: unknown): Obj[] => (Array.isArray(v) ? v.map(obj) : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** A text object: `mrkdwn` is markup, `plain_text` is not. */
function textOf(v: unknown, refs: Refs): string {
  const t = obj(v);
  return t.type === 'plain_text' ? str(t.text) : mrkdwn(str(t.text), refs);
}

/** The marks around a styled run; the spaces at its ends stay outside, or the renderer does not see the marks. */
function styled(text: string, style: Obj): string {
  if (!text.trim()) return text;
  // not one pattern for the three parts: it is quadratic on a long run of spaces, and the text comes from strangers
  const from = text.length - text.trimStart().length;
  const to = text.trimEnd().length;
  let s = text.slice(from, to);
  if (style.code) s = `\`${s.replace(/`/g, "'")}\``;
  else {
    if (style.italic) s = `_${s}_`;
    if (style.strike) s = `~~${s}~~`;
    if (style.bold) s = `**${s}**`;
  }
  return `${text.slice(0, from)}${s}${text.slice(to)}`;
}

function richInline(elements: unknown, refs: Refs): string {
  return list(elements)
    .map((e) => {
      const style = obj(e.style);
      switch (e.type) {
        case 'text':
          return styled(str(e.text), style);
        case 'link':
          return styled(link(str(e.url), str(e.text) || undefined, refs), { ...style, code: false });
        case 'user':
          return `@${refs.user?.(str(e.user_id)) ?? str(e.user_id)}`;
        case 'channel':
          return `#${refs.channel?.(str(e.channel_id)) ?? str(e.channel_id)}`;
        case 'broadcast':
          return `@${str(e.range)}`;
        case 'emoji':
          return emojiOf(str(e.name));
        case 'date':
          return str(e.fallback);
        default:
          return str(e.text) || str(e.fallback);
      }
    })
    .join('');
}

const quoted = (s: string) => s.split('\n').map((l) => `> ${l}`).join('\n');

function richText(b: Obj, refs: Refs): string {
  return list(b.elements)
    .map((e) => {
      if (e.type === 'rich_text_list') {
        const pad = '  '.repeat(Math.min(Number(e.indent) || 0, 5));
        const from = (Number(e.offset) || 0) + 1;
        return list(e.elements).map((x, i) => `${pad}${e.style === 'ordered' ? `${from + i}.` : '-'} ${richInline(x.elements, refs).replace(/\n/g, ' ')}`).join('\n');
      }
      const s = richInline(e.elements, refs);
      if (e.type === 'rich_text_quote') return quoted(s);
      if (e.type === 'rich_text_preformatted') return `\`\`\`\n${s}\n\`\`\``;
      return s.replace(/\n$/, '');
    })
    .join('\n');
}

function block(b: Obj, refs: Refs, skipped: Set<string>): string {
  switch (b.type) {
    case 'header':
      return styled(oneLine(textOf(b.text, refs)), { bold: true });
    case 'section':
      return [b.text ? textOf(b.text, refs) : '', ...list(b.fields).map((f) => textOf(f, refs)), elementOf(obj(b.accessory), refs)].filter(Boolean).join('\n');
    case 'context':
      return list(b.elements).map((e) => (e.type === 'image' ? '' : textOf(e, refs))).filter(Boolean).join(' · ');
    case 'divider':
      return '———';
    case 'image':
      return link(str(b.image_url), str(b.alt_text) || str(obj(b.title).text) || 'image', refs);
    case 'video':
      return link(str(b.title_url) || str(b.video_url), str(obj(b.title).text) || 'video', refs);
    case 'rich_text':
      return richText(b, refs);
    case 'markdown':
      return str(b.text);
    case 'actions':
      return list(b.elements).map((e) => elementOf(e, refs)).filter(Boolean).join(' · ');
    default:
      skipped.add(str(b.type) || 'unknown');
      return '';
  }
}

/** Of the interactive elements only what opens an address means anything here. */
function elementOf(e: Obj, refs: Refs): string {
  if (e.type === 'button' && e.url) return link(str(e.url), textOf(e.text, refs), refs);
  return e.type === 'image' ? link(str(e.image_url), str(e.alt_text) || 'image', refs) : '';
}

export interface Converted {
  text: string;
  /** Types of blocks that have no counterpart. */
  skipped: string[];
}

export function blocksText(blocks: unknown, refs: Refs = {}): Converted {
  const skipped = new Set<string>();
  const text = list(blocks).map((b) => block(b, refs, skipped)).filter(Boolean).join('\n');
  return { text, skipped: [...skipped] };
}

export function attachmentText(a: unknown, refs: Refs = {}): Converted {
  const x = obj(a);
  if (Array.isArray(x.blocks) && x.blocks.length) {
    const c = blocksText(x.blocks, refs);
    if (c.text) return { ...c, text: [mrkdwn(str(x.pretext), refs), quoted(c.text)].filter(Boolean).join('\n') };
  }
  const title = oneLine(str(x.title));
  const inner = [
    x.author_name ? oneLine(str(x.author_name)) : '',
    title ? (x.title_link ? link(str(x.title_link), title, refs) : styled(mrkdwn(title, refs), { bold: true })) : '',
    mrkdwn(str(x.text), refs),
    ...list(x.fields).map((f) => `${styled(oneLine(str(f.title)), { bold: true })}${f.title ? ': ' : ''}${mrkdwn(str(f.value), refs)}`),
    x.image_url ? link(str(x.image_url), 'image', refs) : '',
    mrkdwn(str(x.footer), refs),
  ].filter(Boolean);
  const text = [mrkdwn(str(x.pretext), refs), inner.length ? quoted(inner.join('\n')) : ''].filter(Boolean).join('\n');
  return { text: text || mrkdwn(str(x.fallback), refs), skipped: [] };
}

/* ------------------------------------------------------------------ emoji */

/** Slack's names of the emoji people use most. Any other stays `:name:`, which is also how a workspace's own ones look. */
const EMOJI: Record<string, string> = Object.fromEntries(
  `+1 👍 thumbsup 👍 -1 👎 thumbsdown 👎 heart ❤️ hearts ♥️ blue_heart 💙 green_heart 💚 yellow_heart 💛 purple_heart 💜 orange_heart 🧡 black_heart 🖤 white_heart 🤍 broken_heart 💔 sparkling_heart 💖 heart_eyes 😍
  joy 😂 rolling_on_the_floor_laughing 🤣 rofl 🤣 laughing 😆 satisfied 😆 grinning 😀 smiley 😃 smile 😄 grin 😁 sweat_smile 😅 slightly_smiling_face 🙂 upside_down_face 🙃 wink 😉 blush 😊 innocent 😇 kissing_heart 😘 yum 😋
  stuck_out_tongue 😛 stuck_out_tongue_winking_eye 😜 zany_face 🤪 hugging_face 🤗 thinking_face 🤔 shushing_face 🤫 zipper_mouth_face 🤐 face_with_raised_eyebrow 🤨 neutral_face 😐 expressionless 😑 no_mouth 😶 smirk 😏
  unamused 😒 face_with_rolling_eyes 🙄 grimacing 😬 relieved 😌 pensive 😔 sleepy 😪 sleeping 😴 mask 😷 exploding_head 🤯 face_with_cowboy_hat 🤠 partying_face 🥳 sunglasses 😎 nerd_face 🤓 confused 😕 worried 😟
  slightly_frowning_face 🙁 open_mouth 😮 hushed 😯 astonished 😲 flushed 😳 pleading_face 🥺 frowning 😦 anguished 😧 fearful 😨 cold_sweat 😰 cry 😢 sob 😭 scream 😱 disappointed 😞 sweat 😓 weary 😩 tired_face 😫 rage 😡 angry 😠
  skull 💀 poop 💩 hankey 💩 clown_face 🤡 ghost 👻 alien 👽 robot_face 🤖 see_no_evil 🙈 hear_no_evil 🙉 speak_no_evil 🙊 wave 👋 raised_hand ✋ hand ✋ ok_hand 👌 v ✌️ crossed_fingers 🤞 the_horns 🤘 metal 🤘 call_me_hand 🤙
  point_left 👈 point_right 👉 point_up ☝️ point_up_2 👆 point_down 👇 fist ✊ facepunch 👊 punch 👊 clap 👏 raised_hands 🙌 open_hands 👐 handshake 🤝 pray 🙏 writing_hand ✍️ muscle 💪 eyes 👀 brain 🧠 salute 🫡 saluting_face 🫡
  man-shrugging 🤷‍♂️ woman-shrugging 🤷‍♀️ shrug 🤷 facepalm 🤦 man-facepalming 🤦‍♂️ woman-facepalming 🤦‍♀️ tada 🎉 confetti_ball 🎊 balloon 🎈 birthday 🎂 gift 🎁 trophy 🏆 first_place_medal 🥇 medal 🏅 dart 🎯 rocket 🚀 fire 🔥 star ⭐
  star2 🌟 sparkles ✨ boom 💥 zap ⚡ 100 💯 sunny ☀️ rainbow 🌈 snowflake ❄️ ocean 🌊 coffee ☕ tea 🍵 beer 🍺 beers 🍻 champagne 🍾 clinking_glasses 🥂 wine_glass 🍷 pizza 🍕 hamburger 🍔 cake 🍰 cookie 🍪 doughnut 🍩 taco 🌮 popcorn 🍿
  white_check_mark ✅ heavy_check_mark ✔️ ballot_box_with_check ☑️ x ❌ negative_squared_cross_mark ❎ heavy_plus_sign ➕ heavy_minus_sign ➖ warning ⚠️ no_entry ⛔ no_entry_sign 🚫 stop_sign 🛑 rotating_light 🚨 question ❓ grey_question ❔ exclamation ❗
  bangbang ‼️ bulb 💡 lock 🔒 unlock 🔓 key 🔑 link 🔗 pushpin 📌 paperclip 📎 memo 📝 pencil 📝 pencil2 ✏️ clipboard 📋 calendar 📆 date 📅 chart_with_upwards_trend 📈 chart_with_downwards_trend 📉 bar_chart 📊 mag 🔍 hourglass ⌛
  hourglass_flowing_sand ⏳ alarm_clock ⏰ stopwatch ⏱️ bell 🔔 no_bell 🔕 loudspeaker 📢 mega 📣 speech_balloon 💬 thought_balloon 💭 email 📧 envelope ✉️ inbox_tray 📥 outbox_tray 📤 package 📦 phone ☎️ iphone 📱 computer 💻 keyboard ⌨️
  bug 🐛 beetle 🐞 ant 🐜 bee 🐝 butterfly 🦋 snail 🐌 turtle 🐢 cat 🐱 dog 🐶 monkey_face 🐵 unicorn_face 🦄 parrot 🦜 penguin 🐧 owl 🦉 fox_face 🦊 bear 🐻 whale 🐳 octopus 🐙 crab 🦀 wrench 🔧 hammer 🔨 hammer_and_wrench 🛠️ gear ⚙️ construction 🚧
  ship 🚢 shipit 🐿️ airplane ✈️ car 🚗 bike 🚲 house 🏠 office 🏢 earth_africa 🌍 earth_americas 🌎 earth_asia 🌏 moneybag 💰 dollar 💵 credit_card 💳 gem 💎 art 🎨 musical_note 🎵 headphones 🎧 microphone 🎤 movie_camera 🎥 camera 📷 book 📖 books 📚
  bookmark 🔖 red_circle 🔴 large_blue_circle 🔵 large_green_circle 🟢 large_yellow_circle 🟡 large_orange_circle 🟠 white_circle ⚪ black_circle ⚫ arrow_up ⬆️ arrow_down ⬇️ arrow_left ⬅️ arrow_right ➡️ arrows_counterclockwise 🔄 recycle ♻️ new 🆕 ok 🆗 sos 🆘
  one 1️⃣ two 2️⃣ three 3️⃣ four 4️⃣ five 5️⃣ six 6️⃣ seven 7️⃣ eight 8️⃣ nine 9️⃣ zero 0️⃣ seedling 🌱 evergreen_tree 🌲 four_leaf_clover 🍀 rose 🌹 sunflower 🌻 cherry_blossom 🌸 flag-us 🇺🇸 crown 👑 eyes_closed 😌 melting_face 🫠 face_holding_back_tears 🥹 heart_hands 🫶`
    .trim()
    .split(/\s+/)
    .reduce<Array<[string, string]>>((out, x, i, all) => (i % 2 ? out : [...out, [x, all[i + 1]!]]), []),
);

/** A name with an optional skin tone (`+1::skin-tone-3`) → the emoji; an unknown one stays `:name:`. */
export function emojiOf(name: string): string {
  const base = name.split('::')[0]!;
  return Object.hasOwn(EMOJI, base) ? EMOJI[base]! : `:${base}:`;
}
