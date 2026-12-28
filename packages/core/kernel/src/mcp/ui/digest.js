/* oxlint-disable unicorn/consistent-function-scoping -- a part of one script, see bridge.js */
/* The digest: what waits, what is late, what comes, what was decided. A task can be ticked off here. */
const ticked = new Set();
function render(d) {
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
            host.tell(`The person marked ${labelled(i)} as ${on ? 'done' : 'not done'}.`);
          } else e.target.checked = !on;
        },
      });
    row.append(...[box, el('div', { class: 'grow' }, el('span', { class: 'key' }, i.key ?? ''), ' ', openLink(i.url, i.title)), priority(i.priority), due(d, i)].filter(Boolean));
    return row;
  };
  const section = (title, count, tone, ...body) => el('section', {}, el('h2', {}, title, count !== null && el('span', { class: `pill num ${tone}` }, String(count))), ...body);
  const tasks = (title, part, tone) => part && part.items.length > 0 && section(title, `${part.items.length}${part.more ? '+' : ''}`, tone, el('ul', {}, part.items.map(task)));

  const waiting = [...d.inbox.filter((x) => x.mention), ...d.inbox.filter((x) => !x.mention)];
  const calm = !waiting.length && !d.unread?.length && !d.overdue?.items.length && !d.coming?.items.length && !d.decisions?.length;
  document.querySelector('main').replaceChildren(
    problem,
    el('div', { class: 'head' }, el('div', { class: 'grow' }, el('div', { class: 'small muted' }, d.space), el('h1', {}, host.date(d.today, { weekday: 'long', day: 'numeric', month: 'long' }))), openLink(d.url, 'Open Koles', '')),
    calm ? el('p', { class: 'empty' }, `Nothing waits for you, and nothing new since ${host.date(d.since)}.`) : '',
    tasks('Overdue', d.overdue, 'red') || '',
    tasks('Next 7 days', d.coming, '') || '',
    waiting.length
      ? section(
          'Inbox',
          `${waiting.length}${d.moreInbox ? '+' : ''}`,
          'accent',
          el(
            'ul',
            {},
            waiting.slice(0, 8).map((x) =>
              el(
                'li',
                { class: 'row' },
                el(
                  'div',
                  { class: 'grow' },
                  el('div', {}, x.who ? `${x.who} ` : '', x.url ? openLink(x.url, x.title) : el('span', { class: 'wrap' }, x.title), x.context ? el('span', { class: 'small muted' }, `  ${x.context}`) : ''),
                  x.preview ? el('div', { class: 'small muted wrap' }, x.preview) : '',
                ),
                x.isNew ? el('span', { class: 'pill accent' }, 'New') : '',
              ),
            ),
          ),
          waiting.length > 8 ? el('p', { class: 'small muted' }, `and ${waiting.length - 8} more in Koles`) : '',
        )
      : '',
    d.unread?.length ? section('Unread', null, '', el('div', { class: 'chips' }, d.unread.slice(0, 12).map((x) => el('span', { class: 'pill num' }, `${x.name}  ${x.count}`)))) : '',
    d.decisions?.length
      ? section('Decisions', d.decisions.length, '', el('ul', {}, d.decisions.map((x) => el('li', { class: 'row' }, el('div', { class: 'grow wrap' }, el('span', { class: 'key' }, x.key ?? ''), ` ${x.text}`), el('span', { class: 'small muted num' }, host.date(x.at))))))
      : '',
  );
}
void host.start(render);
