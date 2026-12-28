/* A board: columns by status, filters over what came, the status of a card changes in place. */
const filter = { category: '', priority: '', assignee: '' };
function render(d) {
  const redraw = () => {
    const said = problem.textContent;
    render(d);
    problem.textContent = said;
  };
  const people = [...new Set(d.items.map((i) => i.assigneeId))].filter(Boolean).toSorted((a, b) => nameOf(d, a).localeCompare(nameOf(d, b)));
  const shown = d.items.filter((i) => (!filter.category || i.category === filter.category) && (!filter.priority || (i.priority ?? 'none') === filter.priority) && (!filter.assignee || (i.assigneeId ?? 'none') === filter.assignee));
  const columns = d.categories.filter((c) => (filter.category ? c.id === filter.category : !c.over || shown.some((i) => i.category === c.id)));

  const move = async (i, to, control) => {
    const from = i.category;
    Object.assign(i, { category: to, over: isOver(d, to) });
    const ok = await act(control, () => change(d, i, 'category', to));
    if (ok) host.tell(`The person changed ${labelled(i)}: status is ${titleOf(d, to)}.`);
    else Object.assign(i, { category: from, over: isOver(d, from) });
    redraw();
  };
  const card = (i) => {
    const person = nameOf(d, i.assigneeId);
    return el(
      'li',
      { class: 'card' },
      el(
        'div',
        { class: 'line' },
        may(d, 'category') && el('span', { class: 'tap', title: `${titleOf(d, i.category)}: change the status` }, statusIcon(d, i.category), options(`Status of ${i.key ?? i.title}`, i.category, d.categories.map((c) => [c.id, c.title]), (v, c) => void move(i, v, c))),
        el('span', { class: 'key cut' }, i.key ?? ''),
        el('span', { class: 'end', title: person }, avatar(i.assigneeId && person), aloud(person)),
      ),
      openLink(i.url, el('span', { class: 'two', title: i.title }, i.title)),
      el('div', { class: 'line' }, priority(i.priority), due(d, i)),
    );
  };
  const choose = (name, label, list) =>
    pick(label, filter[name], [['', label], ...list], (v) => {
      filter[name] = v;
      redraw();
    }, null, filter[name] && 'on');
  const total = `${d.items.length}${d.more ? '+' : ''}`;

  const board = el(
    'div',
    { class: 'board', tabindex: '0', role: 'region', 'aria-label': 'Tasks by status' },
    columns.map((c) => {
      const of = shown.filter((i) => i.category === c.id);
      return el('div', { class: 'col' }, el('h2', {}, statusIcon(d, c.id), el('span', { class: 'cut' }, c.title), el('span', { class: 'count end' }, String(of.length))), of.length ? el('ul', {}, of.map(card)) : el('p', { class: 'small muted' }, 'Nothing here'));
    }),
  );
  // the right edge fades while there is more behind it
  const edge = () => board.classList.toggle('more', board.scrollWidth - board.clientWidth - board.scrollLeft > 4);
  board.addEventListener('scroll', edge, { passive: true });
  new ResizeObserver(edge).observe(board);

  document.querySelector('main').replaceChildren(
    problem,
    el(
      'div',
      { class: 'head' },
      el('div', { class: 'name' }, el('h1', { class: 'wrap' }, d.title), el('span', { class: 'count' }, shown.length === d.items.length ? total : `${shown.length} of ${total}`, aloud(' tasks'))),
      el(
        'div',
        { class: 'filters' },
        choose('category', 'Any status', d.categories.map((c) => [c.id, c.title])),
        choose('priority', 'Any priority', [...d.priorities.map((p) => [p, word(p)]), ['none', 'No priority']]),
        choose('assignee', 'Anyone', [...people.map((p) => [p, p === d.me ? `${nameOf(d, p)} (you)` : nameOf(d, p)]), ['none', 'Unassigned']]),
      ),
    ),
    shown.length ? board : el('p', { class: 'empty' }, d.items.length ? 'No task matches these filters.' : 'There are no tasks here yet.'),
  );
}
void host.start(render);
