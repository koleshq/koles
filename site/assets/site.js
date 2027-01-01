// Theme, menu, live demo, tour video, tabs, copy, appear on scroll. Nothing here makes a request to another site.
'use strict';

const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const root = document.documentElement;
const calm = matchMedia('(prefers-reduced-motion: reduce)');
const systemDark = matchMedia('(prefers-color-scheme: dark)');

/* ---------- theme */

const LIGHT = '(prefers-color-scheme: light)';
const isDark = () => (root.dataset.theme ? root.dataset.theme === 'dark' : systemDark.matches);
// Screenshots follow the theme too. A <source> can only ask the system, so a choice made here rewrites its condition.
const themed = $$('source[media]')
  .map((s) => [s, s.dataset.media ?? s.media]) // theme.js may have rewritten it already
  .filter(([, media]) => media.includes(LIGHT));
const repainted = []; // what else follows the theme
const bars = $$('meta[name=theme-color]').map((m) => [m, m.content]);
function paint() {
  const choice = root.dataset.theme;
  const as = choice === 'light' ? '(min-width: 0px)' : '(max-width: 0px)';
  for (const [s, media] of themed) {
    const next = choice ? media.replace(LIGHT, as) : media;
    if (s.media !== next) s.media = next;
  }
  for (const [m, own] of bars) m.content = choice ? bars[choice === 'dark' ? 1 : 0][1] : own;
  const b = $('.theme');
  if (b) b.setAttribute('aria-label', isDark() ? 'Switch to the light theme' : 'Switch to the dark theme');
  for (const f of repainted) f();
}
$('.theme')?.addEventListener('click', () => {
  const next = isDark() ? 'light' : 'dark';
  // the choice that equals the system is not kept, so the page follows the system again
  const same = (next === 'dark') === systemDark.matches;
  if (same) delete root.dataset.theme;
  else root.dataset.theme = next;
  try {
    if (same) localStorage.removeItem('koles-theme');
    else localStorage.setItem('koles-theme', next);
  } catch {
    // storage is closed: the choice lasts until the page is left
  }
  paint();
});
systemDark.addEventListener('change', paint);
paint();

/* ---------- mobile menu */

const menu = $('.menu');
if (menu) {
  menu.addEventListener('click', (e) => {
    if (e.target.closest('a')) menu.open = false;
  });
  document.addEventListener('click', (e) => {
    if (!menu.contains(e.target)) menu.open = false;
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !menu.open) return;
    menu.open = false;
    $('summary', menu).focus();
  });
}

/* ---------- live demo: the button exists only while data-demo-url in index.html holds an https address */

const cta = $('[data-demo-url]');
if (cta?.dataset.demoUrl.startsWith('https://')) {
  const demo = document.createElement('a');
  demo.className = 'btn lg';
  demo.href = cta.dataset.demoUrl;
  demo.rel = 'noopener';
  demo.textContent = 'Live demo';
  cta.firstElementChild.after(demo);
}

/* ---------- tour: plays while it is on the screen, unless the system asks for less motion */

const tour = $('.tour');
if (tour) {
  const video = $('video', tour);
  const button = $('.tour-play', tour);
  const parts = $$('.chap button', tour);
  let off = calm.matches;
  let visible = false;
  let near = 0; // the chapter marked in the HTML
  let resume = null; // the second to go on from, while another file is loading
  let failed = false; // no file could be played
  const label = () => {
    tour.classList.toggle('playing', !video.paused);
    button.setAttribute('aria-label', video.paused ? 'Play the tour' : 'Pause the tour');
  };
  const files = $$('source', video);
  let file = null;
  // The poster is the file of the picture under the video. After a switch the old picture is hidden until the one for this theme
  // and width is here: the window's own background stands meanwhile, never a white frame in the dark theme.
  const still = $('img', tour);
  const frame = $('.tour-v', tour);
  const settle = () => {
    if (!still.complete || !still.naturalWidth) return;
    video.poster = still.currentSrc;
    frame.classList.remove('wait');
  };
  still.addEventListener('load', settle);
  settle();
  const start = () => {
    // load() fetches at once, so it waits until the tour is about to play; after a failure it tries the files again
    if (failed || (resume === null && !video.currentSrc.includes(`${file}.`))) video.load();
    failed = false;
    video.play().catch(() => {});
  };
  // No file could be played: the picture stays, and the button offers to play. The error of a <source> does not bubble, and the
  // browser gets to the last one only when all the others have failed.
  video.addEventListener(
    'error',
    (e) => {
      if (e.target !== video && e.target !== files.at(-1)) return;
      failed = true;
      off = true;
      video.pause();
    },
    true,
  );
  const mark = () => {
    if (resume !== null) return; // between two files the time is not the tour's
    let i = parts.length - 1;
    while (i && video.currentTime < Number(parts[i].dataset.t) - 0.15) i--;
    const from = Number(parts[i].dataset.t);
    const to = parts[i + 1] ? Number(parts[i + 1].dataset.t) : video.duration || from + 6;
    parts[i].style.setProperty('--p', Math.min(1, Math.max(0, (video.currentTime - from) / (to - from))));
    if (i === near) return;
    near = i;
    parts.forEach((p, n) => (n === i ? p.setAttribute('aria-current', 'true') : p.removeAttribute('aria-current')));
  };
  // A video picks its <source> once. When the theme or the width asks for another one, that file goes on from the same second.
  const pick = () => {
    const name = files.find((s) => !s.media || matchMedia(s.media).matches).getAttribute('src').replace(/\.\w+$/, '');
    if (name === file) return;
    if (file) {
      frame.classList.add('wait');
      video.removeAttribute('poster');
      setTimeout(settle); // a picture that is here already may send no load event
    }
    file = name;
    const playing = !video.paused;
    if (!video.readyState && !playing && resume === null) return;
    resume ??= video.currentTime;
    video.preload = 'auto';
    video.load();
    if (playing) start();
    label();
  };
  video.addEventListener('loadedmetadata', () => {
    if (resume === null) return;
    video.currentTime = resume;
    resume = null;
  });
  repainted.push(pick);
  matchMedia('(max-width: 700px)').addEventListener('change', pick);
  pick();
  video.addEventListener('play', label);
  video.addEventListener('pause', label);
  video.addEventListener('timeupdate', mark);
  const toggle = () => {
    off = !video.paused;
    if (off) video.pause();
    else start();
  };
  button.addEventListener('click', toggle);
  video.addEventListener('click', toggle);
  for (const p of parts) {
    p.addEventListener('click', () => {
      const jump = () => {
        video.currentTime = Number(p.dataset.t);
        mark();
      };
      off = false;
      if (video.readyState) jump();
      else video.addEventListener('loadedmetadata', jump, { once: true });
      start();
    });
  }
  // it stands on the first screen, so the page itself loads first
  const watchTour = () =>
    new IntersectionObserver(
      ([e]) => {
        visible = e.isIntersecting;
        if (visible && !off) start();
        else if (!visible) video.pause();
      },
      { threshold: 0.35 },
    ).observe(video);
  if (document.readyState === 'complete') watchTour();
  else addEventListener('load', () => setTimeout(watchTour, 600));
  label();
}

/* ---------- tabs */

for (const list of $$('[role=tablist]')) {
  const tabs = $$('[role=tab]', list);
  const select = (tab, focus) => {
    for (const t of tabs) {
      const on = t === tab;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
      document.getElementById(t.getAttribute('aria-controls')).classList.toggle('on', on);
    }
    if (focus) tab.focus();
  };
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

/* ---------- copy */

for (const copy of $$('.copy')) {
  const text = $('.copy-l', copy);
  let timer = 0;
  copy.addEventListener('click', async () => {
    const term = copy.closest('.term');
    const code = $('.pane.on code', term) ?? $('pre code', term);
    try {
      await navigator.clipboard.writeText(code.textContent.trimEnd());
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

/* ---------- a click on a link glides; the keyboard's focus jumps, so it is never off the screen */

document.addEventListener('click', (e) => {
  const a = e.target.closest('a[href*="#"]');
  if (!a || a.pathname !== location.pathname || a.host !== location.host || calm.matches) return;
  root.style.scrollBehavior = 'smooth';
  setTimeout(() => (root.style.scrollBehavior = ''), 1000);
});

/* ---------- a wide table shows that it goes on */

for (const box of $$('.cmp-t')) {
  const look = () => box.classList.toggle('more', box.scrollWidth - box.clientWidth - box.scrollLeft > 4);
  box.addEventListener('scroll', look, { passive: true });
  new ResizeObserver(look).observe(box);
}

/* ---------- a link to an answer opens it */

function openAnswer() {
  const q = location.hash.length > 1 && document.getElementById(location.hash.slice(1));
  if (q && q.matches('details')) q.open = true;
}
addEventListener('hashchange', openAnswer);
openAnswer();

/* ---------- appear on scroll, and the context meter */

function count(el) {
  const to = Number(el.dataset.count);
  const ms = to > 5000 ? 1400 : 500;
  const begin = performance.now();
  const step = (now) => {
    const t = Math.min(1, Math.max(0, (now - begin) / ms));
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
const hidden = $$('.rv');
const watch = new IntersectionObserver(
  (entries) => {
    for (const { isIntersecting, target } of entries) {
      if (!isIntersecting) continue;
      watch.unobserve(target);
      reveal(target);
    }
  },
  // the tall top margin counts everything above the screen as seen, so a jump past a section still shows it
  { rootMargin: '1000000px 0px -8% 0px' },
);
hidden.forEach((n) => watch.observe(n));
// Keyboard focus must never land on something invisible.
document.addEventListener('focusin', (e) => {
  const n = e.target.closest('.rv');
  if (n) reveal(n);
});
