/* oxlint-disable unicorn/consistent-function-scoping -- a part of one script, see bridge.js */
/* A task card: status, priority and assignee change in place; the rest is read. */
function render(d) {
  const i = d.item;
  const set = (field, value, said) => async (control) => {
    const before = { ...i };
    const ok = await act(control, async () => {
      await change(d, i, field, value);
      const fresh = host.view(await host.tool('koles_task', { task: i.id }));
      host.tell(`The person changed ${labelled(i)}: ${said}.`);
      if (fresh) Object.assign(d, fresh);
      else Object.assign(i, { [field === 'assignee' ? 'assigneeId' : field]: value, ...(field === 'category' && { over: isOver(d, value) }) });
    });
    if (!ok) Object.assign(i, before);
    const said_ = problem.textContent;
    render(d);
    problem.textContent = said_;
  };
  const fact = (label, node) => el('div', { class: 'field' }, el('h2', {}, label), el('div', { class: 'value' }, node));
  const status = may(d, 'category')
    ? pick('Status', i.category, d.categories.map((c) => [c.id, c.title]), (v, c) => void set('category', v, `status is ${titleOf(d, v)}`)(c))
    : el('span', { class: `pill ${i.over ? 'green' : ''}` }, titleOf(d, i.category));
  const level = may(d, 'priority')
    ? pick('Priority', i.priority ?? '', [['', 'None'], ...d.priorities.map((p) => [p, word(p)])], (v, c) => void set('priority', v || null, `priority is ${v || 'none'}`)(c))
    : (priority(i.priority) ?? 'None');
  const mine = i.assigneeId === d.me;
  document.querySelector('main').replaceChildren(
    problem,
    el('div', { class: 'head' }, el('div', { class: 'grow' }, el('div', { class: 'small muted' }, el('span', { class: 'key' }, i.key ?? ''), d.project ? `  ${d.project.name}` : '  Private'), el('h1', { class: 'wrap' }, i.title)), due(d, i)),
    el(
      'div',
      { class: 'facts' },
      fact('Status', status),
      fact('Priority', level),
      fact('Assignee', el('span', { class: 'cut' }, nameOf(d, i.assigneeId), mine ? ' (you)' : '')),
      i.start && fact('Starts', el('span', { class: 'num' }, host.date(i.start))),
      fact('Due', el('span', { class: 'num' }, i.due ? host.date(i.due, { day: 'numeric', month: 'short', year: 'numeric' }) : 'No date')),
    ),
    i.description ? el('div', { class: 'body text', tabindex: '0', role: 'region', 'aria-label': 'Description' }, i.description) : '',
    el(
      'div',
      { class: 'foot' },
      may(d, 'category') && !i.over && el('button', { class: 'main', type: 'button', onclick: (e) => void set('category', d.categories.find((c) => c.over).id, 'it is done')(e.currentTarget) }, 'Mark done'),
      may(d, 'assignee') && !mine && el('button', { type: 'button', onclick: (e) => void set('assignee', d.me, 'it is assigned to them')(e.currentTarget) }, 'Assign to me'),
      openLink(i.url, 'Open in Koles', ''),
    ),
  );
}
void host.start(render);
