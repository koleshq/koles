// Tabs, copy buttons and the mobile menu. Nothing here makes a network request.
'use strict';

function select(tab, focus) {
  const list = tab.closest('[role=tablist]');
  for (const t of list.querySelectorAll('[role=tab]')) {
    const on = t === tab;
    t.setAttribute('aria-selected', String(on));
    t.tabIndex = on ? 0 : -1;
    document.getElementById(t.getAttribute('aria-controls')).classList.toggle('on', on);
  }
  if (focus) tab.focus();
}

for (const list of document.querySelectorAll('[role=tablist]')) {
  const tabs = [...list.querySelectorAll('[role=tab]')];
  list.addEventListener('click', (e) => {
    const tab = e.target.closest('[role=tab]');
    if (tab) select(tab);
  });
  list.addEventListener('keydown', (e) => {
    const i = tabs.indexOf(document.activeElement);
    const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
    if (i < 0 || to === undefined) return;
    e.preventDefault();
    select(tabs[(to + tabs.length) % tabs.length], true);
  });
}

// "Run with Docker" and "MCP" lead to the same block, each to its own tab.
for (const link of document.querySelectorAll('[data-tab]')) {
  link.addEventListener('click', () => {
    const tab = document.getElementById(link.dataset.tab);
    if (tab) select(tab);
  });
}
if (location.hash === '#mcp') {
  const tab = document.getElementById('t-claude');
  if (tab) select(tab);
}

const copy = document.querySelector('.copy');
if (copy) {
  let timer;
  copy.addEventListener('click', async () => {
    const code = document.querySelector('.code .panel.on code');
    try {
      await navigator.clipboard.writeText(code.textContent);
      copy.textContent = 'Copied';
    } catch {
      getSelection().selectAllChildren(code);
      copy.textContent = 'Selected';
    }
    clearTimeout(timer);
    timer = setTimeout(() => (copy.textContent = 'Copy'), 1800);
  });
}

const menu = document.querySelector('.menu');
if (menu) {
  menu.addEventListener('click', (e) => {
    if (e.target.closest('a')) menu.open = false;
  });
  document.addEventListener('click', (e) => {
    if (!menu.contains(e.target)) menu.open = false;
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') menu.open = false;
  });
}

// The other screens of the product window, once the page itself has loaded.
addEventListener('load', () => {
  for (const img of document.querySelectorAll('.win img[loading=lazy]')) img.loading = 'eager';
});
