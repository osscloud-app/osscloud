// The PDF viewer inside a room: draws each page with PDF.js as it scrolls
// into view, records how long each page is on screen (sent with the room's
// other events), and offers "Ask about this page" when the room has chat.
// The legacy build: the same PDF.js with fallbacks for newer JavaScript
// that some browsers (older Safari) don't have.
import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist/legacy/build/pdf.mjs';

GlobalWorkerOptions.workerSrc = '/a/pdf.worker.mjs';

const root = document.getElementById('pdf');
const m = /^\/r\/([A-Za-z0-9_-]+)/.exec(location.pathname);
if (root) {
  const src = root.getAttribute('data-src');
  const file = root.getAttribute('data-file');
  const title = root.getAttribute('data-title') || 'this file';
  const ask = root.hasAttribute('data-ask');
  const endpoint = m ? `/r/${m[1]}/e` : null;
  const shown = {};
  const spent = {};
  const queue = [];
  const status = document.getElementById('pdf-status');

  const flush = (force) => {
    const now = Date.now();
    for (const p of Object.keys(shown)) { spent[p] = (spent[p] || 0) + (now - shown[p]); shown[p] = now; }
    for (const p of Object.keys(spent)) { if (spent[p] >= 1000) queue.push({ type: 'page', file, page: Number(p), ms: Math.round(spent[p]) }); delete spent[p]; }
    if (!endpoint || !queue.length) return;
    const body = JSON.stringify({ events: queue.splice(0, 50) });
    if (force && navigator.sendBeacon) navigator.sendBeacon(endpoint, new Blob([body], { type: 'application/json' }));
    else fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => {});
  };

  getDocument({ url: src, isEvalSupported: false, enableXfa: false }).promise.then(async (pdf) => {
    const slow = document.getElementById('pdf-slow');
    if (slow) slow.remove();
    if (status) status.textContent = `${pdf.numPages} page${pdf.numPages === 1 ? '' : 's'}`;
    const first = await pdf.getPage(1);
    const base = first.getViewport({ scale: 1 });
    const pages = [];
    for (let n = 1; n <= pdf.numPages; n++) {
      const wrap = document.createElement('section');
      wrap.className = 'pdf-page';
      wrap.dataset.page = String(n);
      const canvas = document.createElement('canvas');
      canvas.style.aspectRatio = `${base.width} / ${base.height}`;
      canvas.setAttribute('aria-label', `${title}, page ${n}`);
      wrap.appendChild(canvas);
      const bar = document.createElement('div');
      bar.className = 'pdf-page-bar';
      bar.innerHTML = `<span>Page ${n} of ${pdf.numPages}</span>`;
      if (ask) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn small';
        b.textContent = 'Ask about this page';
        b.setAttribute('data-ask', `${title}, page ${n}`);
        bar.appendChild(b);
      }
      wrap.appendChild(bar);
      root.appendChild(wrap);
      pages.push(wrap);
    }
    const drawn = new Set();
    const draw = async (wrap) => {
      const n = Number(wrap.dataset.page);
      if (drawn.has(n)) return;
      drawn.add(n);
      const page = await pdf.getPage(n);
      const width = wrap.clientWidth || 800;
      const vp = page.getViewport({ scale: (width / page.getViewport({ scale: 1 }).width) * (window.devicePixelRatio || 1) });
      const canvas = wrap.querySelector('canvas');
      canvas.width = vp.width;
      canvas.height = vp.height;
      await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
    };
    const io = new IntersectionObserver((entries) => {
      const now = Date.now();
      for (const e of entries) {
        const n = e.target.dataset.page;
        if (e.isIntersecting) draw(e.target);
        if (e.intersectionRatio >= 0.5 && document.visibilityState === 'visible') { if (!shown[n]) shown[n] = now; }
        else if (shown[n]) { spent[n] = (spent[n] || 0) + (now - shown[n]); delete shown[n]; }
      }
    }, { threshold: [0, 0.5], rootMargin: '400px 0px' });
    pages.forEach((p) => io.observe(p));
  }).catch(() => {
    if (status) status.textContent = 'This PDF couldn’t be shown here.';
    const fb = document.getElementById('pdf-fallback');
    if (fb) fb.hidden = false;
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { flush(true); for (const p of Object.keys(shown)) delete shown[p]; }
  });
  setInterval(() => flush(false), 30000);
}

// Back returns through the browser's history when the viewer was opened from
// that room page, so the page comes back on the same tab and scroll spot.
const back = document.querySelector('.viewer-top a.icon-btn');
if (back) {
  back.addEventListener('click', (e) => {
    let from = '';
    try { from = sessionStorage.getItem('room-back') || ''; sessionStorage.removeItem('room-back'); } catch { /* storage off */ }
    if (from && from === new URL(back.href).pathname && history.length > 1) { e.preventDefault(); history.back(); }
  });
}
