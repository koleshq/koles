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
  const fact = (label, node, cls = '') => el('div', { class: `fact ${cls}` }, el('h2', {}, label), node);
  const value = (...nodes) => el('div', { class: 'value' }, ...nodes);
  const day = (x) => host.date(x, { day: 'numeric', month: 'short', year: 'numeric' });
  const status = may(d, 'category')
    ? pick('Status', i.category, d.categories.map((c) => [c.id, c.title]), (v, c) => void set('category', v, `status is ${titleOf(d, v)}`)(c), statusIcon(d, i.category))
    : value(statusIcon(d, i.category), titleOf(d, i.category));
  const level = may(d, 'priority')
    ? pick('Priority', i.priority ?? '', [['', 'None'], ...d.priorities.map((p) => [p, word(p)])], (v, c) => void set('priority', v || null, `priority is ${v || 'none'}`)(c), levelIcon(i.priority))
    : value(levelIcon(i.priority), i.priority ? word(i.priority) : el('span', { class: 'muted' }, 'None'));
  const mine = i.assigneeId === d.me;
  const late = isLate(d, i);
  // pairs only: a fact without a pair takes the whole row
  const more = [i.start && ['Starts', value(el('span', { class: 'num' }, day(i.start)))], d.project && ['Project', value(el('span', { class: 'cut' }, d.project.name))]].filter(Boolean);
  document.querySelector('main').replaceChildren(
    problem,
    el(
      'div',
      { class: 'top' },
      el('div', { class: 'line' }, i.key && el('span', { class: 'key tag' }, i.key), statusPill(d, i.category), !d.project && el('span', { class: 'small muted' }, 'Private')),
      el('h1', { class: 'wrap' }, i.title),
    ),
    el(
      'div',
      { class: 'facts' },
      fact('Status', status),
      fact('Priority', level),
      fact('Assignee', value(avatar(i.assigneeId && nameOf(d, i.assigneeId)), el('span', { class: i.assigneeId ? 'cut' : 'muted' }, nameOf(d, i.assigneeId), mine ? ' (you)' : ''))),
      fact('Due', el('div', { class: `value num ${late ? 'late' : ''}` }, i.due ? [icon('day'), el('span', { class: 'cut' }, day(i.due), late && ' · Overdue')] : el('span', { class: 'muted' }, 'No due date'))),
      more.map(([label, node]) => fact(label, node, more.length === 1 ? 'wide' : '')),
    ),
    i.description ? el('div', { class: 'body text', tabindex: '0', role: 'region', 'aria-label': 'Description' }, i.description) : '',
    el(
      'div',
      { class: 'foot' },
      may(d, 'category') && !i.over && el('button', { class: 'main', type: 'button', onclick: (e) => void set('category', d.categories.find((c) => c.over).id, 'it is done')(e.currentTarget) }, 'Mark done'),
      may(d, 'assignee') && !mine && el('button', { type: 'button', onclick: (e) => void set('assignee', d.me, 'it is assigned to them')(e.currentTarget) }, 'Assign to me'),
      openApp(i.url),
    ),
  );
}
void host.start(render);
