// Runs before the first paint (loaded without `defer` in <head>): shows the
// last photo of the day straight from the browser cache until app.js fetches
// today's photo, and the app icons in their last style.
'use strict';
try {
  const last = JSON.parse(localStorage.getItem('launcher:lastPhoto'));
  if (last && typeof last.src === 'string' && /^\/unsplash\/photo-[A-Za-z0-9_-]+\?[^"'()\\\s]*$/.test(last.src)) {
    const s = document.documentElement.style;
    s.setProperty('--photo', `url("${last.src}")`);
    s.setProperty('--photo-pos', 'center');
    if (/^#[0-9a-fA-F]{3,8}$/.test(last.color || '')) s.setProperty('--photo-color', last.color);
  }
} catch { /* no storage: the illustration shows until the photo loads */ }
// The app icons' style, as last shown (rail.js keeps it).
try {
  const icons = JSON.parse(localStorage.getItem('launcher:rail:v1'))?.icons;
  if (/^(apps|brand|accent2|soft|mono|aurora|neon)$/.test(icons || '')) document.documentElement.dataset.ossIcons = icons;
} catch { /* no storage: app colours */ }
