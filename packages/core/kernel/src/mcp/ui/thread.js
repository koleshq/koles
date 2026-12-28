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
    return el('div', { class: 'make' }, el('label', {}, el('h2', {}, 'Task'), title), el('label', {}, el('h2', {}, 'Project'), where), create);
  };

  const linked = (t) => openLink(t.url, [statusIcon(d, t.category), el('span', { class: 'key' }, t.key ?? 'Task'), el('span', { class: 'grow cut', title: t.title }, t.title), el('span', { class: 'pill' }, titleOf(d, t.category)), icon('out')], 'linked');
  const message = (m) =>
    el(
      'li',
      { class: `msg${m.id === d.asked ? ' asked' : ''}` },
      avatar(m.author, 'big'),
      el(
        'div',
        {},
        el(
          'div',
          { class: 'by' },
          el('strong', { class: 'cut' }, m.author),
          when(d, m.at),
          offered && making !== m.id && el('button', { class: 'quiet make-it', type: 'button', onclick: () => ((making = m.id), redraw(), document.querySelector('.make input')?.focus()) }, icon('plus'), 'Turn into a task'),
        ),
        el('div', { class: 'text' }, m.body),
        d.tasks.filter((t) => t.from === m.id).map(linked),
        offered && making === m.id && form(m),
      ),
    );
  const replies = d.messages.length - 1;
  document.querySelector('main').replaceChildren(
    problem,
    el(
      'div',
      { class: 'head' },
      el('div', { class: 'name' }, placeIcon(d.title), el('h1', { class: 'cut', title: d.title ?? '' }, placeName(d.title ?? 'Thread')), el('span', { class: 'count' }, `${replies}${d.more ? '+' : ''} ${replies === 1 && !d.more ? 'reply' : 'replies'}`)),
      d.url ? openApp(d.url) : '',
    ),
    el('ul', { class: 'thread' }, d.messages.map(message)),
    d.more ? el('p', { class: 'empty small' }, 'Older replies are in Koles.') : '',
  );
}
void host.start(render);
