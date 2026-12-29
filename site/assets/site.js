// Theme, menu, carousel, tour video, tabs, copy, appear on scroll. Nothing here makes a request to another site.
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
  .filter((s) => s.media.includes(LIGHT))
  .map((s) => [s, s.media]);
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

/* ---------- carousel: a strip that scrolls and snaps, so a finger moves it natively */

const car = $('.car');
if (car) {
  const EACH = 5000;
  const track = $('.car-track', car);
  const slides = $$('.slide', car);
  const dots = $$('.dots button', car);
  const cap = $('.car-cap', car);
  const play = $('.car-play', car);
  let at = 0;
  let stopped = calm.matches; // by the person, or by their system
  let seen = false;
  let timer = 0;
  let going = null; // the slide a scroll we started is on its way to
  let landing = 0;
  const holds = new Set(); // hover, focus, finger

  const running = () => !stopped && seen && !holds.size && !document.hidden;
  function schedule() {
    clearTimeout(timer);
    const on = running();
    car.classList.toggle('running', on);
    if (on) timer = setTimeout(() => go((at + 1) % slides.length), EACH);
  }
  function show(i) {
    if (i === at) return;
    at = i;
    dots.forEach((d, n) => (n === i ? d.setAttribute('aria-current', 'true') : d.removeAttribute('aria-current')));
    // spoken only when a person moves the slides
    cap.setAttribute('aria-live', running() ? 'off' : 'polite');
    $('b', cap).textContent = dots[i].getAttribute('aria-label');
    $('span', cap).textContent = dots[i].dataset.cap;
    schedule();
  }
  function go(i) {
    going = i;
    clearTimeout(landing);
    landing = setTimeout(() => (going = null), 1200);
    track.scrollTo({ left: slides[i].offsetLeft - slides[0].offsetLeft, behavior: calm.matches ? 'auto' : 'smooth' });
    show(i);
  }
  track.addEventListener(
    'scroll',
    () => {
      const i = Math.max(0, Math.min(slides.length - 1, Math.round(track.scrollLeft / track.clientWidth)));
      if (going === null) show(i);
      else if (Math.abs(track.scrollLeft - going * track.clientWidth) < 2) going = null;
    },
    { passive: true },
  );
  dots.forEach((d, i) => d.addEventListener('click', () => go(i)));
  car.addEventListener('keydown', (e) => {
    if (e.target === play) return;
    const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: slides.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    const i = (to + slides.length) % slides.length;
    go(i);
    if (e.target.closest('.dots')) dots[i].focus();
  });
  const hold = (why, on) => {
    if (on) holds.add(why);
    else holds.delete(why);
    schedule();
  };
  car.addEventListener('pointerenter', (e) => e.pointerType === 'mouse' && hold('hover', true));
  car.addEventListener('pointerleave', () => hold('hover', false));
  // a mouse click leaves the focus on a dot; only the keyboard's focus holds the slides
  car.addEventListener('focusin', (e) => e.target !== play && e.target.matches(':focus-visible') && hold('focus', true));
  car.addEventListener('focusout', (e) => !car.contains(e.relatedTarget) && hold('focus', false));
  track.addEventListener(
    'touchstart',
    () => {
      going = null;
      hold('finger', true);
    },
    { passive: true },
  );
  for (const end of ['touchend', 'touchcancel']) track.addEventListener(end, () => hold('finger', false), { passive: true });
  const label = () => {
    car.classList.toggle('stopped', stopped);
    play.setAttribute('aria-label', stopped ? 'Play the slides' : 'Pause the slides');
  };
  play.addEventListener('click', () => {
    stopped = !stopped;
    label();
    schedule();
  });
  calm.addEventListener('change', () => {
    stopped = calm.matches;
    label();
    schedule();
  });
  document.addEventListener('visibilitychange', schedule);
  addEventListener('resize', () => track.scrollTo({ left: at * track.clientWidth, behavior: 'auto' }));
  new IntersectionObserver(
    ([e]) => {
      seen = e.isIntersecting;
      schedule();
    },
    { threshold: 0.3 },
  ).observe(track);
  label();
  // the other slides, once the page itself has loaded
  addEventListener('load', () => setTimeout(() => $$('img[loading=lazy]', track).forEach((img) => (img.loading = 'eager')), 1500));
}

/* ---------- tour: plays while it is on the screen, unless the system asks for less motion */

const tour = $('.tour');
if (tour) {
  const video = $('video', tour);
  const button = $('.tour-play', tour);
  const parts = $$('.chap button', tour);
  let off = calm.matches;
  let visible = false;
  let near = -1;
  let resume = null; // the second to go on from, while another file is loading
  const label = () => {
    tour.classList.toggle('playing', !video.paused);
    button.setAttribute('aria-label', video.paused ? 'Play the tour' : 'Pause the tour');
  };
  video.removeAttribute('controls'); // they are for a page without this script; here the round button does it
  const files = $$('source', video);
  let file = null;
  const start = () => {
    // load() fetches at once, so it waits until the tour is about to play
    if (resume === null && !video.currentSrc.includes(`${file}.`)) video.load();
    video.play().catch(() => {});
  };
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
    file = name;
    video.poster = `${name}-poster.webp`;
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
  new IntersectionObserver(
    ([e]) => {
      visible = e.isIntersecting;
      if (visible && !off) start();
      else if (!visible) video.pause();
    },
    { threshold: 0.35 },
  ).observe(video);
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
