// Team celebrations: the tile under the clocks, the live toast and the
// effects. A press starts a 60-second celebration for the whole workspace or
// joins the one that is live. Talks to /celebrate (stack/launcher/celebrate.cgi).
// Uses $, el, getJSON, announce and state from app.js.
'use strict';

(() => {
  const LIVE_MS = 60_000;
  const SLOW_MS = 20_000;
  const FAST_MS = 2_000;
  const NOTE_MS = 10_000;
  const SEEN_KEY = 'launcher:celebrate-seen:v2';
  const VERB = { sale: 'landed a sale', five: 'sent the team a high five', cheers: 'raised a glass', fire: 'is celebrating' };
  const CHIP = ['#fde68a', '#93c5fd', '#f9a8d4', '#6ee7b7', '#c4b5fd', '#fca5a5', '#fdba74'];

  const HAND = 'M8 15V6.5a1.5 1.5 0 0 1 3 0V4.5a1.5 1.5 0 0 1 3 0v1a1.5 1.5 0 0 1 3 0v4a1.5 1.5 0 0 1 3 0V15a7 7 0 0 1-7 7h-1a6 6 0 0 1-5-2.7L3.6 15.4a1.6 1.6 0 0 1 2.5-2z';
  const HAND_GAPS = 'M11 6.5V12M14 5.5V12M17 9.5v3';
  const ICON = {
    sale: '<path d="M8 4h8v5a4 4 0 0 1-8 0zM8 6H5a3 3 0 0 0 3 4M16 6h3a3 3 0 0 1-3 4M12 13v4M8 20h8M9.5 17h5"/>',
    five: `<path d="${HAND} ${HAND_GAPS}"/>`,
    cheers: '<path d="M5 8v11.5A1.5 1.5 0 0 0 6.5 21h7a1.5 1.5 0 0 0 1.5-1.5V8M15 10.5h2a2 2 0 0 1 2 2V15a2 2 0 0 1-2 2h-2M5 8a2.5 2.5 0 0 1 3-2.5 3 3 0 0 1 5 0A2.5 2.5 0 0 1 15 8z"/>',
    fire: '<path d="M10 3l1.8 5.2L17 10l-5.2 1.8L10 17l-1.8-5.2L3 10l5.2-1.8zM18 15l.9 2.1L21 18l-2.1.9L18 21l-.9-2.1L15 18l2.1-.9z"/>',
  };
  const icon = (k, size = 18) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[k]}</svg>`;
  const handSvg = (stroke, fill) => `<svg viewBox="0 0 24 24" fill="none" stroke="${stroke}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${HAND}" fill="${fill}"/><path d="${HAND_GAPS}"/></svg>`;
  const MUG = '<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="5.8" y="9" width="8.4" height="11.2" rx="1" fill="#f59e0b" stroke="none"/><path d="M5 8v11.5a1.5 1.5 0 0 0 1.5 1.5h7a1.5 1.5 0 0 0 1.5-1.5V8"/><path d="M15 10.5h2a2 2 0 0 1 2 2v2.5a2 2 0 0 1-2 2h-2"/><path d="M8.2 11.5v6.5M11.8 11.5v6.5" stroke="#92400e" stroke-width="1.2" opacity=".6"/><path d="M4.4 8.6c-.6-1.8.6-3.2 2.2-3c.4-1.4 2.4-2 3.6-.9c1-1.1 3-.8 3.5.6c1.4-.2 2.4 1 2 2.4c.4.9-.2 1.7-1 1.6c-.4.6-1.2.6-1.6.1c-.6.5-1.6.5-2-.1c-.6.5-1.6.5-2.1 0c-.5.5-1.4.4-1.8-.1c-.8.3-1.7 0-2-.6z" fill="#fff"/></svg>';

  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const rnd = (a, b) => a + Math.random() * (b - a);
  const pick = (a) => a[Math.floor(Math.random() * a.length)];
  const TAU = Math.PI * 2;

  // --- effects: one canvas loop for particles, animated SVG sprites for hands and mugs ---
  const canvas = $('cel-canvas');
  const sprites = $('cel-sprites');
  const ctx = canvas.getContext('2d');
  const CAP = 1600;
  const CONF = ['#fbbf24', '#f472b6', '#60a5fa', '#34d399', '#f87171', '#a78bfa', '#ffffff'];
  const FW = [['#fde68a', '#fbbf24', '#fff7d6'], ['#f9a8d4', '#f472b6', '#ffe4f1'], ['#93c5fd', '#60a5fa', '#e0f2fe'], ['#6ee7b7', '#34d399', '#ecfdf5'], ['#c4b5fd', '#a78bfa', '#f5f3ff']];
  const EASE_IN = 'cubic-bezier(.5,0,.9,.6)';
  let W = 0; let H = 0; let P = []; let born = []; let raf = 0; let last = 0;
  const room = (n) => Math.max(0, Math.min(Math.round(n), CAP - P.length));

  function size() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    W = innerWidth; H = innerHeight;
    canvas.width = W * dpr; canvas.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  size();
  addEventListener('resize', size);

  // The middle of the area beside the rail.
  function centre(spread) {
    const r = document.querySelector('.stage').getBoundingClientRect();
    return {
      x: r.left + r.width / 2 + (spread ? rnd(-.22, .22) * r.width : 0),
      y: r.top + r.height * .42 + (spread ? rnd(-.12, .12) * r.height : 0),
      r,
    };
  }
  function jolt() {
    if (state.current) return;
    $('cel-tile').animate([{ transform: 'translate(0,0)' }, { transform: 'translate(0,4px)' }, { transform: 'translate(0,-3px)' }, { transform: 'translate(0,0)' }], { duration: 260 });
  }

  function cannon(x, dir, n) {
    for (let i = room(n); i > 0; i--) {
      const a = (-90 + dir * rnd(18, 42)) * Math.PI / 180; const s = rnd(11, 20) * Math.min(1.4, H / 700);
      P.push({ t: 'c', x, y: H + 8, vx: Math.cos(a) * s, vy: Math.sin(a) * s, r: rnd(0, TAU), vr: rnd(-.18, .18), ph: rnd(0, TAU), w: rnd(7, 11), h: rnd(3.5, 6), sh: Math.floor(rnd(0, 3)), c: pick(CONF), l: 0, m: rnd(190, 260) });
    }
  }
  function confetti(p) {
    const { r } = centre();
    cannon(r.left, 1, 90 * p); cannon(r.right, -1, 90 * p);
    if (p >= 1) setTimeout(() => { cannon(r.left, 1, 45); cannon(r.right, -1, 45); kick(); }, 240);
  }
  function rocket(x, ty, pal, big) {
    P.push({ t: 'r', x, y: H, vx: rnd(-.5, .5), vy: -Math.sqrt(2 * .12 * (H - ty)), pal, big, tr: [], l: 0, m: 600 });
  }
  function explode(p) {
    born.push({ t: 'fl', x: p.x, y: p.y, c: p.pal[2], l: 0, m: 20 });
    const n = room(p.big ? 130 : 85); const peony = Math.random() < .5;
    for (let i = 0; i < n; i++) {
      const a = i / n * TAU + rnd(-.04, .04); const s = peony ? rnd(.6, 4.6) : rnd(3, 4.2) * (p.big ? 1.25 : 1);
      born.push({ t: 's', x: p.x, y: p.y, vx: Math.cos(a) * s, vy: Math.sin(a) * s, c: pick(p.pal), l: 0, m: rnd(60, 95) });
    }
  }
  function fire(p) {
    const { r } = centre();
    const k = p >= 1 ? 5 : 2;
    for (let i = 0; i < k; i++) {
      setTimeout(() => { rocket(r.left + r.width * rnd(.15, .85), r.top + rnd(60, r.height * .4), pick(FW), p >= 1 && i === k - 1); kick(); }, i * (p >= 1 ? 280 : 220));
    }
  }
  function sprite(svg, left, top, S, origin) {
    const d = el('div', { style: `left:${left}px;top:${top}px;width:${S}px;height:${S}px;transform-origin:${origin};opacity:0`, html: svg });
    sprites.append(d);
    return d;
  }
  function run(d, frames, D) {
    d.animate(frames, { duration: D, fill: 'forwards' });
    d.animate([{ opacity: 0 }, { opacity: 1, offset: .2 }, { opacity: 1, offset: .84 }, { opacity: 0 }], { duration: D, fill: 'forwards' }).onfinish = () => d.remove();
  }
  const HT = (k, x, y, r, s, m) => `translate(${x * k}px,${y * k}px) rotate(${r}deg) scale(${s})${m ? ' scaleX(-1)' : ''}`;
  // A high five in depth: a palm coming out of the screen meets the back of a
  // hand coming in from the viewer.
  function five(p) {
    const S = p >= 1 ? 140 : 96; const k = S / 120; const D = 1200;
    const { x: X, y: Y } = centre(p < 1);
    const L = X - S / 2; const T = Y - S / 2;
    run(sprite(handSvg('#ffffff', 'rgba(255,255,255,.16)'), L, T, S, '50% 60%'), [
      { transform: HT(k, 10, -40, 0, .22), easing: EASE_IN },
      { transform: HT(k, -38, -4, 26, .9), offset: .55 },
      { transform: HT(k, -44, -8, 30, .84), offset: .63, easing: 'ease-out' },
      { transform: HT(k, -38, -4, 26, .9), offset: .78, easing: 'ease-in' },
      { transform: HT(k, -20, -34, 16, .45) }], D);
    run(sprite(handSvg('#fde68a', '#f5b52a'), L, T, S, '50% 60%'), [
      { transform: HT(k, 170, 190, -40, 3.4, 1), easing: EASE_IN },
      { transform: HT(k, 22, 10, -18, 1.1, 1), offset: .55 },
      { transform: HT(k, 28, 16, -20, 1.18, 1), offset: .63, easing: 'ease-out' },
      { transform: HT(k, 22, 10, -18, 1.1, 1), offset: .78, easing: 'ease-in' },
      { transform: HT(k, 140, 170, -34, 2.8, 1) }], D);
    setTimeout(() => {
      const bx = X - 8 * k; const by = Y - .5 * S;
      P.push({ t: 'bl', x: bx, y: by, k, l: 0, m: 24, a: [-90, -55, -125, -20, -160] }, { t: 'ring', x: X, y: Y - .15 * S, l: 0, m: 28, R: p >= 1 ? 110 : 70 });
      for (let i = room(p >= 1 ? 36 : 18); i > 0; i--) {
        const a = rnd(Math.PI * 1.1, Math.PI * 1.9); const s = rnd(3, 8);
        P.push({ t: 'st', x: bx, y: by, vx: Math.cos(a) * s, vy: Math.sin(a) * s, c: pick(CONF), l: 0, m: rnd(35, 60), r: rnd(4, 7) });
      }
      jolt(); kick();
    }, D * .55);
  }
  const MT = (k, x, y, r, m) => `translate(${x * k}px,${y * k}px) rotate(${r}deg)${m ? ' scaleX(-1)' : ''}`;
  // Two mugs clink at the rims and splash.
  function cheers(p) {
    const S = p >= 1 ? 140 : 96; const k = S / 120; const D = 1300; const u = S / 24;
    const { x: X, y: Y0 } = centre(p < 1);
    const PY = Y0 + .36 * S;
    for (const s of [1, -1]) {
      const px = X - s * 58 * k; const m = s > 0;
      run(sprite(MUG, px - 10 * u, PY - 21 * u, S, `${10 * u}px ${21 * u}px`), [
        { transform: MT(k, -s * 150, 70, -s * 12, m), easing: 'ease-out' },
        { transform: MT(k, -s * 70, 14, 0, m), offset: .3 },
        { transform: MT(k, -s * 86, 18, -s * 8, m), offset: .42, easing: EASE_IN },
        { transform: MT(k, 0, 0, s * 24, m), offset: .55, easing: 'ease-out' },
        { transform: MT(k, -s * 5, 0, s * 17, m), offset: .63, easing: 'ease-in-out' },
        { transform: MT(k, 0, 0, s * 24, m), offset: .72 },
        { transform: MT(k, -s * 12, 4, s * 12, m), offset: .84, easing: 'ease-in' },
        { transform: MT(k, -s * 150, 70, -s * 8, m) }], D);
    }
    setTimeout(() => {
      const ox = X; const oy = PY - .73 * S;
      P.push({ t: 'bl', x: ox, y: oy - .1 * S, k, l: 0, m: 20, a: [-90, -58, -122] });
      for (let i = room(p >= 1 ? 46 : 22); i > 0; i--) {
        const a = (-90 + rnd(-62, 62)) * Math.PI / 180; const s = rnd(3, 8.5) * k;
        P.push({ t: 'bd', x: ox + rnd(-8, 8) * k, y: oy, vx: Math.cos(a) * s, vy: Math.sin(a) * s, r: rnd(2.2, 4.6) * k, c: Math.random() < .8 ? '#fbbf24' : '#f59e0b', l: 0, m: rnd(55, 80) });
      }
      for (let i = room(p >= 1 ? 16 : 8); i > 0; i--) {
        const a = (-90 + rnd(-70, 70)) * Math.PI / 180; const s = rnd(1.5, 4.5) * k;
        P.push({ t: 'fm', x: ox + rnd(-10, 10) * k, y: oy + 4, vx: Math.cos(a) * s, vy: Math.sin(a) * s, r: rnd(3, 6.5) * k, l: 0, m: rnd(40, 65) });
      }
      jolt(); kick();
    }, D * .55);
  }
  // A small burst from under the toast, while an app is open.
  function mini() {
    const r = $('cel-toast').getBoundingClientRect();
    for (let i = room(40); i > 0; i--) {
      const a = rnd(.15, .85) * Math.PI; const s = rnd(2, 6);
      P.push({ t: 'c', x: r.left + r.width / 2 + rnd(-40, 40), y: r.bottom, vx: Math.cos(a) * s * 1.4, vy: Math.sin(a) * s - 3, r: rnd(0, TAU), vr: rnd(-.2, .2), ph: rnd(0, TAU), w: rnd(6, 9), h: rnd(3, 5), sh: Math.floor(rnd(0, 3)), c: pick(CONF), l: 0, m: rnd(60, 90) });
    }
    kick();
  }

  function step(p, f) {
    p.l += f;
    if (p.l >= p.m) return false;
    const k = (x) => x ** f;
    if (p.t === 'c') {
      p.vx *= k(.982); p.vy = Math.min(p.vy * k(.982) + .32 * f, 2.6); p.ph += .13 * f; p.r += p.vr * f;
      p.x += (p.vx + Math.sin(p.ph) * .9) * f; p.y += p.vy * f;
    } else if (p.t === 'r') {
      p.tr.push([p.x, p.y]); if (p.tr.length > 10) p.tr.shift();
      p.vy += .12 * f; p.x += p.vx * f; p.y += p.vy * f;
      if (p.vy > -.6) { explode(p); return false; }
    } else if (p.t === 's' || p.t === 'st') {
      p.vx *= k(.955); p.vy = p.vy * k(.955) + (p.t === 's' ? .05 : .08) * f; p.x += p.vx * f; p.y += p.vy * f;
    } else if (p.t === 'bd') {
      p.vx *= k(.99); p.vy += .3 * f; p.x += p.vx * f; p.y += p.vy * f;
    } else if (p.t === 'fm') {
      p.vx *= k(.96); p.vy = p.vy * k(.97) + .16 * f; p.x += p.vx * f; p.y += p.vy * f;
    }
    return true;
  }
  function star(x, y, r) {
    ctx.beginPath(); ctx.moveTo(x, y - r);
    ctx.quadraticCurveTo(x, y, x + r, y); ctx.quadraticCurveTo(x, y, x, y + r);
    ctx.quadraticCurveTo(x, y, x - r, y); ctx.quadraticCurveTo(x, y, x, y - r); ctx.fill();
  }
  function draw(p) {
    const t = Math.max(0, p.l / p.m);
    ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over'; ctx.shadowBlur = 0;
    if (p.t === 'c') {
      ctx.globalAlpha = Math.min(1, (p.m - p.l) / 40);
      const sy = Math.cos(p.ph * 1.4);
      ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.r); ctx.scale(1, sy);
      if (sy < 0) ctx.globalAlpha *= .7;
      ctx.fillStyle = p.c;
      if (p.sh === 0) ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
      else if (p.sh === 1) { ctx.beginPath(); ctx.arc(0, 0, p.h * .75, 0, TAU); ctx.fill(); } else ctx.fillRect(-p.w, -1.2, p.w * 2, 2.4);
      ctx.restore();
    } else if (p.t === 'bd') {
      ctx.globalAlpha = Math.min(1, (p.m - p.l) / 18); ctx.fillStyle = p.c;
      ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(Math.atan2(p.vy, p.vx) + Math.PI / 2);
      ctx.beginPath(); ctx.ellipse(0, 0, p.r, p.r * 1.45, 0, 0, TAU); ctx.fill(); ctx.restore();
    } else if (p.t === 'fm') {
      ctx.globalAlpha = Math.min(1, (p.m - p.l) / 20); ctx.fillStyle = '#fff';
      ctx.beginPath(); ctx.arc(p.x, p.y, p.r * (1 - t * .3), 0, TAU); ctx.fill();
    } else if (p.t === 'bl' || p.t === 'ring') {
      ctx.shadowColor = 'rgba(0,0,0,.35)'; ctx.shadowBlur = 6;
      ctx.strokeStyle = '#fff'; ctx.lineCap = 'round';
      if (p.t === 'bl') {
        ctx.globalAlpha = 1 - t; ctx.lineWidth = 4 * p.k;
        for (const deg of p.a) {
          const a = deg * Math.PI / 180; const r0 = (22 + t * 20) * p.k; const r1 = r0 + 20 * p.k;
          ctx.beginPath(); ctx.moveTo(p.x + Math.cos(a) * r0, p.y + Math.sin(a) * r0); ctx.lineTo(p.x + Math.cos(a) * r1, p.y + Math.sin(a) * r1); ctx.stroke();
        }
      } else {
        const e = 1 - (1 - t) ** 3;
        ctx.globalAlpha = (1 - t) * .8; ctx.lineWidth = 4 * (1 - t) + .5;
        ctx.beginPath(); ctx.arc(p.x, p.y, 12 + e * p.R, 0, TAU); ctx.stroke();
      }
    } else {
      ctx.globalCompositeOperation = 'lighter';
      if (p.t === 'r') {
        ctx.strokeStyle = p.pal[0]; ctx.lineCap = 'round';
        for (let i = 1; i < p.tr.length; i++) {
          ctx.globalAlpha = i / p.tr.length * .8; ctx.lineWidth = i / p.tr.length * 3;
          ctx.beginPath(); ctx.moveTo(p.tr[i - 1][0], p.tr[i - 1][1]); ctx.lineTo(p.tr[i][0], p.tr[i][1]); ctx.stroke();
        }
        ctx.globalAlpha = 1; ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(p.x, p.y, 2.2, 0, TAU); ctx.fill();
      } else if (p.t === 'fl') {
        ctx.globalAlpha = (1 - t) * .35; ctx.fillStyle = p.c; ctx.beginPath(); ctx.arc(p.x, p.y, 8 + t * 40, 0, TAU); ctx.fill();
      } else if (p.t === 's') {
        if (t > .55 && Math.random() < .35) return;
        ctx.globalAlpha = 1 - t; ctx.strokeStyle = p.c; ctx.lineWidth = 2; ctx.lineCap = 'round';
        ctx.beginPath(); ctx.moveTo(p.x - p.vx * 2.6, p.y - p.vy * 2.6); ctx.lineTo(p.x, p.y); ctx.stroke();
      } else if (p.t === 'st') {
        ctx.globalAlpha = 1 - t; ctx.fillStyle = p.c; star(p.x, p.y, p.r * (1 - t * .6));
      }
    }
  }
  function kick() { if (!raf) { last = performance.now(); raf = requestAnimationFrame(tick); } }
  function tick(now) {
    const f = Math.min(3, (now - last) / 16.67); last = now;
    ctx.clearRect(0, 0, W, H);
    P = P.filter((p) => step(p, f)).concat(born); born = [];
    P.forEach(draw);
    ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over'; ctx.shadowBlur = 0;
    if (P.length) raf = requestAnimationFrame(tick);
    else { raf = 0; ctx.clearRect(0, 0, W, H); }
  }
  function stopEffects() {
    P = []; born = [];
    ctx.clearRect(0, 0, W, H);
    sprites.replaceChildren();
    for (const d of document.querySelectorAll('.cel-pill')) d.remove();
  }
  const FX = { sale: confetti, five, cheers, fire };
  // Full effects on the home page; a small burst while an app is open.
  function play(kind, power) {
    if (reduced.matches || !FX[kind] || (cel.live && cel.muted === cel.live.id)) return;
    if (state.current) mini();
    else { FX[kind](power); kick(); }
  }

  // --- live celebration ---------------------------------------------------------
  const cel = { live: null, muted: null, after: 0, skew: 0, timer: 0, tick: 0, hide: 0, lastPress: 0, localStart: 0, noted: false, missed: [], replaying: false, queue: [] };
  const serverNow = () => Date.now() + cel.skew;
  // Ids of the celebrations this browser has shown, live or replayed.
  const seenIds = () => { try { const v = JSON.parse(localStorage.getItem(SEEN_KEY)); return Array.isArray(v) ? v : []; } catch { return []; } };
  const markSeen = (...ids) => { try { localStorage.setItem(SEEN_KEY, JSON.stringify([...new Set([...seenIds(), ...ids])].slice(-100))); } catch { /* ignore */ } };
  const unseen = () => { const s = new Set(seenIds()); return cel.missed.filter((m) => !s.has(m.id)); };
  const chipColour = (name) => CHIP[[...String(name)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % CHIP.length];
  const initials = (name) => String(name).trim().split(/\s+/).map((w) => w[0] || '').join('').slice(0, 2).toUpperCase() || '?';

  async function talk(body) {
    const url = `/celebrate?after=${cel.after}&since=0`;
    if (!body) return getJSON(url);
    const res = await fetch(url, {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'manual',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (res.type === 'opaqueredirect' || !res.ok) throw new Error(`/celebrate: ${res.status}`);
    return res.json();
  }

  function renderWho(m) {
    const chips = $('cel-chips');
    chips.replaceChildren(...m.people.slice(0, 5).map((p) => el('b', { style: `background:${chipColour(p.name)}`, title: p.name, text: initials(p.name) })));
    if (m.people.length > 5) chips.append(el('b', { style: 'background:#e5e7eb', text: `+${m.people.length - 5}` }));
    $('cel-presses').textContent = `${m.presses} ${m.presses === 1 ? 'press' : 'presses'}`;
  }
  function headline(m) {
    $('cel-ico').innerHTML = icon(m.kind);
    $('cel-text').textContent = `${m.by} ${VERB[m.kind] || 'is celebrating'}${m.note ? ` · ${m.note}` : ''}`;
  }
  function pill(name, kind) {
    const r = $('cel-toast').getBoundingClientRect();
    const d = el('div', { class: 'cel-pill', html: icon(kind, 12), style: `left:${r.left + rnd(10, Math.max(20, r.width - 90))}px;top:${r.bottom + 6}px` });
    d.append(name);
    document.body.append(d);
    d.animate([{ transform: 'translateY(-8px) scale(.6)', opacity: 0 }, { transform: 'translateY(0) scale(1.05)', opacity: 1, offset: .2 }, { transform: 'translateY(26px) scale(1)', opacity: 0 }],
      { duration: reduced.matches ? 1 : 1600, easing: 'ease-out' }).onfinish = () => d.remove();
  }
  function showToast() {
    clearTimeout(cel.hide);
    if (cel.live && cel.muted === cel.live.id) return;
    $('cel-toast').classList.add('on');
  }
  function hideToast(after) {
    clearTimeout(cel.hide);
    cel.hide = setTimeout(() => $('cel-toast').classList.remove('on'), after);
  }

  // A celebration this page hasn't shown yet.
  function begin(m) {
    cel.live = m;
    cel.noted = false;
    headline(m);
    renderWho(m);
    $('cel-join').hidden = false;
    const left = m.start * 1000 + LIVE_MS - serverNow();
    $('cel-note').hidden = !(m.mine && serverNow() - m.start * 1000 < NOTE_MS);
    if (!$('cel-note').hidden) {
      $('cel-note-text').value = '';
      setTimeout(() => { $('cel-note').hidden = true; }, NOTE_MS - (serverNow() - m.start * 1000));
    }
    $('cel-bar').getAnimations().forEach((a) => a.cancel());
    $('cel-bar').animate([{ transform: `scaleX(${Math.max(0, left / LIVE_MS)})` }, { transform: 'scaleX(0)' }], { duration: Math.max(0, left), fill: 'forwards' });
    clearInterval(cel.tick);
    cel.tick = setInterval(countdown, 250);
    countdown();
    $('cel-lbl').textContent = 'Join in';
    renderMissed();
    showToast();
    const fresh = serverNow() - m.start * 1000 < 4000;
    const startedHere = m.mine && Date.now() - cel.localStart < 5000;
    if (fresh && !startedHere) play(m.kind, 1);
    if (!m.mine) announce(`${m.by} ${VERB[m.kind]}. Join in from the celebration at the top.`);
  }
  function countdown() {
    if (!cel.live) return;
    const s = Math.max(0, Math.ceil((cel.live.start * 1000 + LIVE_MS - serverNow()) / 1000));
    $('cel-left').textContent = `Join in · ${s}s`;
    if (!s) { clearInterval(cel.tick); poll(); }
  }
  function end() {
    const m = cel.live;
    cel.live = null;
    cel.after = 0;
    cel.queue = [];
    clearInterval(cel.tick);
    markSeen(m.id);
    $('cel-join').hidden = true;
    $('cel-note').hidden = true;
    const others = m.people.length - 1;
    $('cel-presses').textContent = others > 0 ? `${others} ${others === 1 ? 'person' : 'people'} joined in` : '';
    $('cel-lbl').textContent = 'Celebrate a win';
    hideToast(cel.muted === m.id ? 0 : 4000);
  }
  // Other people's presses, spread over the gap until the next poll.
  function playQueue() {
    const batch = cel.queue.splice(0, 6);
    cel.queue = [];
    if (cel.muted === cel.live?.id) return;
    batch.forEach((j, i) => setTimeout(() => { if (cel.live && cel.muted !== cel.live.id) { play(j.kind, .5); pill(j.name, j.kind); } }, i * (FAST_MS / 6)));
  }

  function apply(d) {
    if (!d || d.ok === false) return;
    cel.skew = d.now * 1000 - Date.now();
    $('cel-count').textContent = d.today ? `${d.today} today` : '';
    if (Array.isArray(d.missed)) cel.missed = d.missed;
    const m = d.live;
    if (m) {
      const joins = Array.isArray(d.joins) ? d.joins : [];
      const isNew = !cel.live || cel.live.id !== m.id;
      if (isNew) {
        // Joins made before this page saw the celebration aren't played.
        cel.after = Math.max(0, ...joins.map((j) => j.seq));
        begin(m);
      } else {
        for (const j of joins) {
          if (j.seq <= cel.after) continue;
          cel.after = j.seq;
          if (!j.mine) cel.queue.push(j);
        }
        cel.live = m;
        headline(m);
        renderWho(m);
        playQueue();
      }
    } else if (cel.live) {
      end();
    }
    renderMissed();
  }

  function poll() {
    clearTimeout(cel.timer);
    const next = () => { cel.timer = setTimeout(poll, cel.live ? FAST_MS : SLOW_MS); };
    if (document.visibilityState !== 'visible') { next(); return; }
    talk().then(apply).catch(() => {}).finally(next);
  }

  function press(kind) {
    const now = Date.now();
    if (now - cel.lastPress < 250) return;
    cel.lastPress = now;
    const joining = !!cel.live && serverNow() < cel.live.start * 1000 + LIVE_MS;
    if (joining && cel.muted === cel.live.id) { cel.muted = null; showToast(); }
    if (!joining) cel.localStart = now;
    play(kind, joining ? .5 : 1);
    if (joining) pill('You', kind);
    talk({ action: 'press', kind }).then((d) => {
      if (d && d.ok === false && d.message) announce(d.message);
      apply(d);
      clearTimeout(cel.timer);
      cel.timer = setTimeout(poll, cel.live ? FAST_MS : SLOW_MS);
    }).catch(() => announce('Could not reach the server. Try again.'));
  }

  // --- missed celebrations (last 24 hours) ---------------------------------------
  function renderMissed() {
    const n = unseen().length;
    const show = n > 0 && !cel.live && !cel.replaying;
    $('cel-missed').hidden = !show;
    if (show) $('cel-missed-text').textContent = `You missed ${n} ${n === 1 ? 'celebration' : 'celebrations'}`;
  }
  const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
  async function replay() {
    const list = unseen();
    if (!list.length || cel.replaying) return;
    cel.replaying = true;
    cel.stopReplay = false;
    renderMissed();
    for (const m of list) {
      if (cel.live || cel.stopReplay) break;
      headline(m);
      renderWho(m);
      $('cel-join').hidden = true;
      $('cel-note').hidden = true;
      $('cel-bar').getAnimations().forEach((a) => a.cancel());
      showToast();
      announce(`${m.by} ${VERB[m.kind]}${m.note ? `: ${m.note}` : ''}`);
      play(m.kind, 1);
      const joins = (m.joins || []).slice(-12);
      const gap = joins.length ? 6000 / joins.length : 0;
      await wait(1500);
      for (const j of joins) {
        if (cel.live || cel.stopReplay) break;
        play(j.kind, .5);
        pill(j.name, j.kind);
        await wait(gap);
      }
      markSeen(m.id);
      if (cel.stopReplay) break;
      await wait(1200);
    }
    if (cel.stopReplay) markSeen(...list.map((m) => m.id));
    if (!cel.live) hideToast(0);
    cel.replaying = false;
    renderMissed();
  }
  function dismissMissed() {
    markSeen(...cel.missed.map((m) => m.id));
    renderMissed();
  }

  // --- wiring ------------------------------------------------------------------
  for (const b of document.querySelectorAll('[data-cel]')) {
    const inToast = !!b.closest('.cel-join');
    b.insertAdjacentHTML('afterbegin', icon(b.dataset.cel, inToast ? 17 : 18));
    b.addEventListener('click', () => {
      if (!reduced.matches) b.animate([{ transform: 'scale(1)' }, { transform: 'scale(.9)' }, { transform: 'scale(1.04)' }, { transform: 'scale(1)' }], { duration: 320 });
      press(b.dataset.cel);
    });
  }
  $('cel-note').addEventListener('submit', (e) => {
    e.preventDefault();
    const note = $('cel-note-text').value.trim();
    $('cel-note').hidden = true;
    if (!note || !cel.live || cel.noted) return;
    cel.noted = true;
    talk({ action: 'note', id: cel.live.id, note }).then(apply).catch(() => {});
  });
  // Close: hides the toast and stops this celebration's effects for this person.
  $('cel-close').addEventListener('click', () => {
    if (cel.live) cel.muted = cel.live.id;
    cel.stopReplay = true;
    stopEffects();
    hideToast(0);
  });
  $('cel-replay').addEventListener('click', replay);
  $('cel-dismiss').addEventListener('click', dismissMissed);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') poll(); });
  poll();
})();
