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
  const card = (i) =>
    el(
      'li',
      { class: 'card' },
      el('div', {}, el('span', { class: 'key' }, i.key ?? ''), ' ', openLink(i.url, i.title)),
      el('div', { class: 'meta' }, priority(i.priority), due(d, i), el('span', { class: 'small muted cut' }, nameOf(d, i.assigneeId))),
      may(d, 'category') && pick(`Status of ${i.key ?? i.title}`, i.category, d.categories.map((c) => [c.id, c.title]), (v, c) => void move(i, v, c)),
    );
  const choose = (name, label, options) =>
    pick(label, filter[name], [['', label], ...options], (v) => {
      filter[name] = v;
      redraw();
    });

  document.querySelector('main').replaceChildren(
    problem,
    el('div', { class: 'head' }, el('h1', { class: 'grow wrap' }, d.title), el('span', { class: 'small muted num' }, `${shown.length} of ${d.items.length}${d.more ? '+' : ''} tasks`)),
    el(
      'div',
      { class: 'filters' },
      choose('category', 'Any status', d.categories.map((c) => [c.id, c.title])),
      choose('priority', 'Any priority', [...d.priorities.map((p) => [p, word(p)]), ['none', 'No priority']]),
      choose('assignee', 'Anyone', [...people.map((p) => [p, p === d.me ? `${nameOf(d, p)} (you)` : nameOf(d, p)]), ['none', 'Nobody']]),
    ),
    shown.length
      ? el(
          'div',
          { class: 'board', tabindex: '0', role: 'region', 'aria-label': 'Tasks by status' },
          columns.map((c) => {
            const of = shown.filter((i) => i.category === c.id);
            return el('div', { class: 'col' }, el('h2', {}, el('span', {}, c.title), el('span', { class: 'num' }, String(of.length))), of.length ? el('ul', {}, of.map(card)) : el('p', { class: 'small muted' }, 'Nothing here'));
          }),
        )
      : el('p', { class: 'empty' }, d.items.length ? 'No task matches these filters.' : 'There are no tasks here yet.'),
  );
}
void host.start(render);
