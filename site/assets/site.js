// Tabs, the message-to-task demo, the context meter, copy, the menu. Nothing here makes a network request.
'use strict';

const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const calm = matchMedia('(prefers-reduced-motion: reduce)');
const EASE = 'cubic-bezier(0.16, 1, 0.3, 1)';
document.documentElement.classList.add('js');

/* ---------- a plate that slides to the active button */

function slideTo(group, button) {
  const s = $('.slider', group);
  s.style.width = `${button.offsetWidth}px`;
  s.style.transform = `translateX(${button.offsetLeft}px)`;
}
const groups = $$('.tabs, .seg');
const active = (g) => $('[aria-selected=true], [aria-pressed=true]', g);
function placeAll() {
  for (const g of groups) {
    g.classList.add('no-slide');
    slideTo(g, active(g));
    void g.offsetWidth;
    g.classList.remove('no-slide');
  }
}

/* ---------- tabs */

function select(tab, focus) {
  const list = tab.closest('[role=tablist]');
  for (const t of $$('[role=tab]', list)) {
    const on = t === tab;
    t.setAttribute('aria-selected', String(on));
    t.tabIndex = on ? 0 : -1;
    document.getElementById(t.getAttribute('aria-controls')).classList.toggle('on', on);
  }
  slideTo(list, tab);
  const note = tab.dataset.note && $('.note');
  if (note && note.textContent !== tab.dataset.note) {
    note.classList.add('out');
    setTimeout(() => {
      note.textContent = active(list).dataset.note;
      note.classList.remove('out');
    }, 160);
  }
  if (focus) tab.focus();
}
for (const list of $$('[role=tablist]')) {
  const tabs = $$('[role=tab]', list);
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
for (const link of $$('[data-tab]')) {
  link.addEventListener('click', () => {
    const tab = document.getElementById(link.dataset.tab);
    if (tab) select(tab);
  });
}

/* ---------- message → task */

const demo = $('.demo');
if (demo) {
  const make = $('.make', demo);
  const reset = $('.reset', demo);
  const live = $('.live', demo);
  const seg = $('.seg', demo);
  const src = $('.src', demo);
  const wire = $('.wire', demo);
  const path = $('path', wire);
  const dot = $('circle', wire);
  const say = $('.demo-say');
  const hello = say.textContent;
  const label = { todo: 'To do', doing: 'In progress', done: 'Done' };
  let card = null;
  let timers = [];
  let frame = 0;

  const later = (ms, fn) => timers.push(setTimeout(fn, ms));
  const stop = () => {
    timers.forEach(clearTimeout);
    timers = [];
  };
  const columns = () => $$('.col', demo);
  const counts = () => columns().forEach((c) => ($('.n', c).textContent = $$('.tcard', c).length));

  // An elbow line from the message to the card, like a dependency on the timeline.
  function route() {
    const o = demo.getBoundingClientRect();
    const m = src.getBoundingClientRect();
    const c = card.getBoundingClientRect();
    const r = 6;
    let d;
    let from;
    const x2 = c.left - o.left + 24;
    const top = c.top - o.top;
    const lane = $('.col ul', demo).getBoundingClientRect().top - o.top - 12;
    const drop = `H${x2 - r}Q${x2} ${lane} ${x2} ${lane + r}V${Math.max(top, lane + r)}`;
    if (c.top > m.bottom) {
      // The board is under the chat: go down the left gutter, then in from the side or from above.
      const x = 8;
      const y1 = m.top - o.top + 24;
      const side = columns()[0].offsetLeft === columns()[1].offsetLeft;
      const y2 = side ? top + 16 : lane;
      from = [x, y1];
      d = `M${x} ${y1}V${y2 - r}Q${x} ${y2} ${x + r} ${y2}${side ? `H${c.left - o.left}` : drop}`;
    } else {
      const x1 = m.right - o.left;
      const y1 = m.top - o.top + 24;
      const mid = x1 + 8;
      const v = Math.sign(lane - y1) * Math.min(r, Math.abs(lane - y1) / 2);
      from = [x1, y1];
      d = `M${x1} ${y1}H${mid - r}Q${mid} ${y1} ${mid} ${y1 + v}V${lane - v}Q${mid} ${lane} ${mid + r} ${lane}${drop}`;
    }
    path.setAttribute('d', d);
    dot.setAttribute('cx', from[0]);
    dot.setAttribute('cy', from[1]);
  }
  // Keep the line attached while the card is on its way.
  function follow(ms) {
    cancelAnimationFrame(frame);
    const end = performance.now() + ms;
    const tick = () => {
      if (!card) return;
      route();
      if (performance.now() < end) frame = requestAnimationFrame(tick);
    };
    tick();
  }

  // Change the lists, then animate every card from its old place to the new one.
  function shift(change) {
    const cards = $$('.tcard', demo);
    const before = new Map(cards.map((n) => [n, n.getBoundingClientRect()]));
    cards.forEach((n) => n.getAnimations().forEach((a) => a.id === 'flip' && a.cancel()));
    change();
    counts();
    if (calm.matches) return;
    for (const n of $$('.tcard', demo)) {
      const a = before.get(n);
      if (!a) continue;
      const b = n.getBoundingClientRect();
      if (a.left === b.left && a.top === b.top) continue;
      n.animate([{ transform: `translate(${a.left - b.left}px, ${a.top - b.top}px)` }, { transform: 'none' }], { duration: 640, easing: EASE, id: 'flip' });
    }
  }

  function setStatus(status) {
    if (!card) return;
    live.dataset.status = status;
    for (const b of $$('button', seg)) b.setAttribute('aria-pressed', String(b.dataset.set === status));
    slideTo(seg, active(seg));
    if (card.dataset.status !== status) {
      shift(() => {
        card.dataset.status = status;
        $(`[data-col=${status}] ul`, demo).prepend(card);
      });
      follow(700);
    }
    say.textContent = `ORB-5 is ${label[status]}, on the board and in the thread.`;
  }

  make.addEventListener('click', () => {
    if (card) return;
    stop();
    make.disabled = true;
    $('span', make).textContent = 'Task created';
    reset.disabled = false;
    shift(() => {
      card = $('.tcard', demo).cloneNode(true);
      card.classList.add('new');
      card.dataset.status = 'todo';
      $('.key', card).lastChild.textContent = 'ORB-5';
      $('b', card).textContent = 'Invite teammates from the checklist';
      const av = $('.msg .av', demo).cloneNode(true);
      av.setAttribute('width', 20);
      av.setAttribute('height', 20);
      $('.meta .av', card).replaceWith(av);
      $('.meta .av', card).previousSibling.textContent = 'Thu';
      $('[data-col=todo] ul', demo).prepend(card);
    });
    demo.dataset.step = 'link';
    route();
    if (!calm.matches) {
      const len = path.getTotalLength();
      path.animate([{ strokeDasharray: len, strokeDashoffset: len }, { strokeDasharray: len, strokeDashoffset: 0 }], { duration: 560, easing: 'cubic-bezier(0.65, 0, 0.35, 1)' });
      card.animate([{ opacity: 0, transform: 'translateY(8px) scale(0.97)' }, { opacity: 1, transform: 'none' }], { duration: 480, delay: 400, easing: EASE, fill: 'backwards' });
    }
    say.textContent = 'ORB-5 is on the board, linked to Emma’s message.';
    later(calm.matches ? 0 : 720, () => {
      demo.dataset.step = 'on';
      slideTo(seg, active(seg));
    });
    later(2300, () => setStatus('doing'));
    later(4100, () => setStatus('done'));
  });

  // Picking a status by hand takes over from the script.
  seg.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    stop();
    setStatus(b.dataset.set);
  });

  reset.addEventListener('click', () => {
    stop();
    cancelAnimationFrame(frame);
    setStatus('todo');
    cancelAnimationFrame(frame);
    shift(() => card.remove());
    card = null;
    demo.dataset.step = 'idle';
    make.disabled = false;
    $('span', make).textContent = 'Create task';
    say.textContent = hello;
    make.focus({ preventScroll: true });
    reset.disabled = true;
  });

  new ResizeObserver(() => card && route()).observe(demo);
}

/* ---------- appear on scroll, and the context meter */

function count(el) {
  const to = Number(el.dataset.count);
  const ms = to > 5000 ? 1600 : 500;
  const start = performance.now();
  const step = (now) => {
    const t = Math.min(1, Math.max(0, (now - start) / ms));
    el.textContent = Math.round(to * (1 - (1 - t) ** 4)).toLocaleString('en-US');
    if (t < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
function reveal(n) {
  if (n.classList.contains('in')) return;
  n.classList.add('in');
  if (n.matches('.cost') && !calm.matches) $$('[data-count]', n).forEach(count);
}
const hidden = $$('.rv, .cost');
if ('IntersectionObserver' in window) {
  const seen = new IntersectionObserver((entries) => {
    for (const { isIntersecting, target } of entries) {
      if (!isIntersecting) continue;
      seen.unobserve(target);
      reveal(target);
    }
    // The tall top margin counts everything above the screen as seen, so a jump past a section still shows it.
  }, { rootMargin: '1000000px 0px -10% 0px' });
  hidden.forEach((n) => seen.observe(n));
} else hidden.forEach(reveal);
// Keyboard focus must never land on something invisible.
document.addEventListener('focusin', (e) => {
  const n = e.target.closest('.rv');
  if (n) reveal(n);
});

/* ---------- reading progress */

const bar = $('.progress');
let queued = false;
function progress() {
  queued = false;
  const max = document.documentElement.scrollHeight - innerHeight;
  bar.style.transform = `scaleX(${max > 0 ? Math.min(1, scrollY / max) : 0})`;
}
const ask = () => {
  if (!queued) requestAnimationFrame(progress);
  queued = true;
};
addEventListener('scroll', ask, { passive: true });
addEventListener('resize', () => {
  ask();
  placeAll();
});

/* ---------- copy */

const copy = $('.copy');
if (copy) {
  const text = $('.copy-l', copy);
  let timer;
  copy.addEventListener('click', async () => {
    const code = $('.code-p.on code');
    try {
      await navigator.clipboard.writeText(code.textContent);
      copy.classList.add('ok');
      text.textContent = 'Copied';
    } catch {
      getSelection().selectAllChildren(code);
      text.textContent = 'Selected';
    }
    clearTimeout(timer);
    timer = setTimeout(() => {
      copy.classList.remove('ok');
      text.textContent = 'Copy';
    }, 1800);
  });
}

/* ---------- mobile menu */

const menu = $('.menu');
menu.addEventListener('click', (e) => {
  if (e.target.closest('a')) menu.open = false;
});
document.addEventListener('click', (e) => {
  if (!menu.contains(e.target)) menu.open = false;
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') menu.open = false;
});

placeAll();
progress();
// The other screens of the product window, once the page itself has loaded.
addEventListener('load', () => $$('.win img[loading=lazy]').forEach((img) => (img.loading = 'eager')));
