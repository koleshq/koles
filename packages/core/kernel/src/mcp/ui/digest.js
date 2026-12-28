/* oxlint-disable unicorn/consistent-function-scoping -- a part of one script, see bridge.js */
/* The digest: what waits, what is late, what comes, what was decided. A task can be ticked off here. */
const ticked = new Set();
function render(d) {
  // a tick changes the counts at once, in the strip and in the section
  const counts = [];
  const left = (part) => {
    const n = el('span', {});
    const write = () => (n.textContent = `${part.items.filter((i) => !ticked.has(i.id)).length}${part.more ? '+' : ''}`);
    write();
    counts.push(write);
    return n;
  };
  const task = (i) => {
    const row = el('li', { class: `row${ticked.has(i.id) ? ' done' : ''}` });
    const done = d.categories?.find((c) => c.over);
    const box =
      may(d, 'category') &&
      done &&
      el('input', {
        type: 'checkbox',
        checked: ticked.has(i.id),
        'aria-label': `Done: ${i.title}`,
        onchange: async (e) => {
          const on = e.target.checked;
          const back = i.category;
          if (await act(e.target, () => change(d, i, 'category', on ? done.id : back))) {
            if (on) ticked.add(i.id);
            else ticked.delete(i.id);
            row.classList.toggle('done', on);
            for (const write of counts) write();
            host.tell(`The person marked ${labelled(i)} as ${on ? 'done' : 'not done'}.`);
          } else e.target.checked = !on;
        },
      });
    row.append(
      ...[
        box ? el('span', { class: 'check' }, box, icon('check')) : statusIcon(d, i.category),
        el('span', { class: 'key' }, i.key ?? ''),
        el('div', { class: 'grow' }, openLink(i.url, el('span', { class: 'two', title: i.title }, i.title))),
        priority(i.priority),
        due(d, i),
      ].filter(Boolean),
    );
    return row;
  };
  const section = (title, count, ...body) => el('section', {}, el('h2', {}, title, count !== null && el('span', { class: 'count' }, count)), ...body);
  const tasks = (title, part) => (part?.items.length ? section(title, left(part), el('ul', {}, part.items.map(task))) : '');
  const kpi = (n, label, tone = '') => el('span', { class: `kpi ${tone}` }, el('b', {}, n), label);

  const waiting = [...d.inbox.filter((x) => x.mention), ...d.inbox.filter((x) => !x.mention)];
  const inbox = `${waiting.length}${d.moreInbox ? '+' : ''}`;
  const unread = (d.unread ?? []).reduce((n, x) => n + x.count, 0);
  const calm = !waiting.length && !unread && !d.overdue?.items.length && !d.coming?.items.length && !d.decisions?.length;
  const note = (x) =>
    el(
      'li',
      { class: 'row note' },
      x.who ? avatar(x.who, 'big') : placeIcon(x.context),
      el(
        'div',
        { class: 'grow' },
        el('div', { class: 'wrap' }, x.who && el('strong', {}, `${x.who} `), x.url ? openLink(x.url, x.title) : x.title, x.context && el('span', { class: 'small muted' }, `  ${x.context}`)),
        x.preview && el('div', { class: 'small soft two wrap' }, x.preview),
      ),
      el('span', { class: 'line' }, x.isNew && el('span', { class: 'new', title: 'New' }, aloud('New')), when(d, x.at)),
    );
  document.querySelector('main').replaceChildren(
    problem,
    el('div', { class: 'head' }, el('div', { class: 'grow' }, el('div', { class: 'small muted' }, d.space), el('h1', {}, host.date(d.today, { weekday: 'long', day: 'numeric', month: 'long' }))), openApp(d.url, 'Open Koles')),
    calm
      ? el('p', { class: 'empty' }, `Nothing waits for you, and nothing new since ${host.date(d.since)}.`)
      : el(
          'div',
          { class: 'kpis' },
          d.overdue?.items.length > 0 && kpi(left(d.overdue), 'overdue', 'red'),
          d.coming?.items.length > 0 && kpi(left(d.coming), 'upcoming', 'copper'),
          waiting.length > 0 && kpi(inbox, 'inbox'),
          unread > 0 && kpi(String(unread), 'unread'),
          d.decisions?.length > 0 && kpi(String(d.decisions.length), d.decisions.length === 1 ? 'decision' : 'decisions'),
        ),
    tasks('Overdue', d.overdue),
    tasks('Next 7 days', d.coming),
    waiting.length ? section('Inbox', inbox, el('ul', {}, waiting.slice(0, 8).map(note)), waiting.length > 8 ? el('p', { class: 'small muted' }, `and ${waiting.length - 8} more in Koles`) : '') : '',
    unread ? section('Unread', String(unread), el('div', { class: 'chips' }, d.unread.slice(0, 12).map((x) => el('span', { class: 'pill' }, placeIcon(x.name), placeName(x.name), el('b', {}, String(x.count)))))) : '',
    d.decisions?.length
      ? section('Decisions', String(d.decisions.length), el('ul', { class: 'decided' }, d.decisions.map((x) => el('li', {}, icon('decision'), el('div', { class: 'grow wrap' }, x.key && el('span', { class: 'key' }, `${x.key}  `), x.text), when(d, x.at)))))
      : '',
  );
}
void host.start(render);
