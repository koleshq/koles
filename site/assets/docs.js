// The contents of a documentation page: open where they stand beside the text, and showing which part is read.
'use strict';
{
  const toc = document.querySelector('.toc');
  const wide = matchMedia('(min-width: 1200px)');
  const fold = () => (toc.open = wide.matches);
  fold();
  wide.addEventListener('change', fold);
  const parts = [...toc.querySelectorAll('a')].map((a) => [a, document.getElementById(a.hash.slice(1))]);
  let queued = false;
  const mark = () => {
    queued = false;
    const end = scrollY + innerHeight >= document.documentElement.scrollHeight - 2;
    const at = end ? parts.length - 1 : parts.findLastIndex(([, h]) => h.getBoundingClientRect().top < 140);
    parts.forEach(([a], i) => (i === at ? a.setAttribute('aria-current', 'true') : a.removeAttribute('aria-current')));
  };
  addEventListener(
    'scroll',
    () => {
      if (!queued) requestAnimationFrame(mark);
      queued = true;
    },
    { passive: true },
  );
  mark();
}
