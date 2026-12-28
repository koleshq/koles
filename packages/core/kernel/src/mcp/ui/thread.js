/* A thread: each message can become a task of a chosen project; the task keeps the link to the message. */
let making = null;
let project = null;
function render(d) {
  const redraw = () => render(d);
  const offered = host.acts() && d.can?.create && d.projects.length > 0;
  project ??= d.projects[0]?.id ?? null;

  const form = (m) => {
    const title = el('input', { type: 'text', maxLength: 200, value: m.body.split('\n').find((s) => s.trim())?.trim().slice(0, 200) ?? '' });
    const where = pick('Project', project, d.projects.map((p) => [p.id, p.name]), (v) => (project = v));
    const go = async (button) => {
      if (!title.value.trim()) return title.focus();
      const c = d.can.create;
      const ok = await act(button, async () => {
        await host.tool('koles_execute', { command: c.command, input: { title: title.value.trim(), [c.container]: project, ...(c.source && { [c.source]: m.id }) }, tx: uuid() });
        const fresh = host.view(await host.tool('koles_thread', { message: m.id }));
        if (fresh) Object.assign(d, fresh, { asked: d.asked });
        host.tell(`The person made a task “${title.value.trim()}” from the message ${m.id}.`);
      });
      if (!ok) return undefined;
      making = null;
      return redraw();
    };
    const create = el('button', { class: 'main', type: 'button', onclick: (e) => void go(e.currentTarget) }, 'Create task');
    title.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') void go(create);
      if (e.key === 'Escape') {
        making = null;
        redraw();
      }
    });
    return el('div', { class: 'make' }, el('label', { class: 'field' }, el('h2', {}, 'Task'), title), el('label', { class: 'field' }, el('h2', {}, 'Project'), where), create);
  };

  const message = (m, n) => {
    const from = d.tasks.filter((t) => t.from === m.id);
    return el(
      'li',
      { class: `msg${n ? ' reply' : ''}${m.id === d.asked && n ? ' asked' : ''}` },
      el('div', { class: 'by' }, el('strong', {}, m.author), el('span', { class: 'small muted num' }, m.at ? host.date(m.at, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '')),
      el('div', { class: 'text' }, m.body),
      from.length > 0 && el('div', { class: 'chips' }, from.map((t) => el('span', { class: `pill ${t.over ? 'green' : 'accent'}` }, openLink(t.url, `${t.key ?? 'Task'}  ${titleOf(d, t.category)}`)))),
      offered && (making === m.id ? form(m) : el('div', { class: 'actions' }, el('button', { type: 'button', onclick: () => ((making = m.id), redraw(), document.querySelector('.make input')?.focus()) }, 'Turn into a task'))),
    );
  };
  document.querySelector('main').replaceChildren(
    problem,
    el('div', { class: 'head' }, el('h1', { class: 'grow wrap' }, d.title ?? 'Thread'), d.url ? openLink(d.url, 'Open in Koles', '') : ''),
    el('ul', {}, d.messages.map(message)),
    d.more ? el('p', { class: 'empty small' }, 'Older replies are in Koles.') : '',
  );
}
void host.start(render);
