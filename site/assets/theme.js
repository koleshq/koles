// Runs before the first paint: the theme a person chose on this site, if any. Without a choice the system decides (CSS).
'use strict';
document.documentElement.classList.add('js');
try {
  const saved = localStorage.getItem('koles-theme');
  if (saved === 'light' || saved === 'dark') {
    document.documentElement.dataset.theme = saved;
    // A <source> can only ask the system. Its condition is rewritten while the page is still being read, before a picture is chosen,
    // so no light picture stands in the dark theme until site.js runs. site.js does the same when the theme is switched.
    const light = '(prefers-color-scheme: light)';
    const as = saved === 'light' ? '(min-width: 0px)' : '(max-width: 0px)';
    const reader = new MutationObserver((changes) => {
      for (const { addedNodes } of changes) {
        for (const s of addedNodes) {
          if (s.localName !== 'source' || !s.media.includes(light)) continue;
          s.dataset.media = s.media; // what the page asked for
          s.media = s.media.replace(light, as);
        }
      }
    });
    reader.observe(document.documentElement, { childList: true, subtree: true });
    document.addEventListener('DOMContentLoaded', () => reader.disconnect());
  }
} catch {
  // storage is closed: the system theme is used
}
