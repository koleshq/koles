// Runs before the first paint: the theme a person chose on this site, if any. Without a choice the system decides (CSS).
'use strict';
document.documentElement.classList.add('js');
try {
  const saved = localStorage.getItem('koles-theme');
  if (saved === 'light' || saved === 'dark') document.documentElement.dataset.theme = saved;
} catch {
  // storage is closed: the system theme is used
}
