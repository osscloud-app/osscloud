// The heat map: the version customers see now, with clicks, how far people
// scrolled, or time on each block drawn over it, for everyone or one person,
// next to time on each part, what was clicked most and the visits.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import './heatmap.css';

const VIEWS = [['clicks', 'Clicks'], ['scroll', 'How far they scrolled'], ['time', 'Time on each part']];
const KIND = { button: 'Button', link: 'Link', file: 'File', question: 'Question' };
const mins = (ms) => { const s = Math.round(ms / 1000); return s < 60 ? `${s} s` : `${Math.round(s / 60)} min`; };
const when = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '');
const pct = (x) => `${Math.round(100 * x)}%`;

const FONT = 'font:600 12px/1.4 system-ui,sans-serif';
const S = {
  layer: 'position:absolute;inset:0;pointer-events:none;z-index:40',
  dot: 'position:absolute;width:72px;height:72px;margin:-36px 0 0 -36px;border-radius:50%;background:radial-gradient(closest-side,rgba(214,48,32,.5),rgba(232,118,26,.25) 55%,rgba(240,180,40,0))',
  pill: `position:absolute;top:10px;right:10px;padding:4px 10px;border-radius:999px;color:#fff;white-space:nowrap;${FONT}`,
  tint: 'position:absolute;inset:0;background:#1F4FD1',
  mark: 'position:absolute;left:0;right:0;bottom:-1px;border-bottom:2px dashed #1F4FD1;text-align:right',
  markText: `display:inline-block;margin:0 10px 4px 0;padding:2px 8px;border-radius:6px;background:#fff;color:#173CA3;${FONT}`,
};

// Draws the chosen view over each block of the page in the frame, with
// styles set on each element (the page allows no style sheets of ours).
function draw(doc, view, data) {
  if (!doc || !doc.body) return;
  doc.querySelectorAll('[data-hm]').forEach((x) => x.remove());
  const blocks = [...doc.querySelectorAll('[data-section]')];
  const index = new Map(blocks.map((el, i) => [el.getAttribute('data-section'), i]));
  const make = (tag, css, parent) => { const x = doc.createElement(tag); x.style.cssText = css; parent.appendChild(x); return x; };
  const layer = (el) => {
    if (doc.defaultView.getComputedStyle(el).position === 'static') el.style.position = 'relative';
    const l = make('div', S.layer, el);
    l.setAttribute('data-hm', '');
    l.setAttribute('aria-hidden', 'true');
    return l;
  };
  const pill = (l, text, bg) => { make('span', `${S.pill};background:${bg}`, l).textContent = text; };
  if (view === 'clicks') {
    const per = new Map();
    for (const c of data.clicks) if (index.has(c.section)) per.set(c.section, [...(per.get(c.section) || []), c]);
    for (const el of blocks) {
      const list = per.get(el.getAttribute('data-section'));
      if (!list) continue;
      const l = layer(el);
      for (const c of list) make('span', `${S.dot};left:${c.x / 10}%;top:${c.y / 10}%`, l);
      pill(l, `${list.length} click${list.length === 1 ? '' : 's'}`, '#B4261A');
    }
  }
  if (view === 'scroll') {
    const reached = data.depth.map((d) => index.get(d.section)).filter((i) => i !== undefined);
    if (!reached.length) return;
    const share = blocks.map((_, i) => reached.filter((r) => r >= i).length / reached.length);
    const lastAll = share.reduce((k, s, i) => (s === 1 ? i : k), -1);
    const lastHalf = share.reduce((k, s, i) => (s >= 0.5 && s < 1 ? i : k), -1);
    const firstNone = share.findIndex((s) => s === 0);
    blocks.forEach((el, i) => {
      const l = layer(el);
      make('div', `${S.tint};opacity:${0.03 + 0.17 * share[i]}`, l);
      pill(l, `${pct(share[i])} got here`, '#173CA3');
      const mark = (text, none) => {
        const m = make('div', none ? `${S.mark};border-color:#5B6270` : S.mark, l);
        make('span', none ? `${S.markText};color:#3D4350` : S.markText, m).textContent = text;
      };
      if (i === lastAll && i < blocks.length - 1) mark(reached.length === 1 ? 'They got this far' : 'Everyone got this far', false);
      if (i === lastHalf) mark('Half got this far', false);
      if (i === firstNone - 1) mark('Nobody went past here', true);
    });
  }
  if (view === 'time') {
    const ms = new Map(data.sections.map((s) => [s.section, s.ms]));
    const total = data.sections.reduce((t, s) => t + s.ms, 0) || 1;
    const max = data.sections.reduce((m, s) => Math.max(m, s.ms), 1);
    for (const el of blocks) {
      const v = ms.get(el.getAttribute('data-section'));
      if (!v) continue;
      const color = `hsl(${Math.round(210 - 210 * (v / max))} 85% 38%)`;
      const l = layer(el);
      l.style.outline = `3px solid ${color}`;
      l.style.outlineOffset = '-3px';
      pill(l, `${Math.round((100 * v) / total)}% of reading · ${mins(v)}`, color);
    }
  }
}

export function HeatMap({ roomId, title, company, api, onClose }) {
  const ref = useRef(null);
  const frame = useRef(null);
  const [a, setA] = useState(null);
  const [err, setErr] = useState('');
  const [view, setView] = useState('clicks');
  const [who, setWho] = useState('');

  useEffect(() => {
    const dlg = ref.current;
    if (dlg && !dlg.open) dlg.showModal();
    api('GET', `/rooms/${roomId}/activity`).then((d) => setA(d.activity)).catch((x) => setErr(x.message));
  }, [roomId, api]);

  const one = who === '' ? null : Number(who);
  const data = useMemo(() => {
    if (!a) return null;
    const p = one === null ? null : a.people[one];
    return {
      clicks: (a.clicks || []).filter((c) => one === null || c.who === one),
      depth: (a.depth || []).filter((d) => one === null || d.who === one),
      sections: p ? p.sections || [] : a.sections,
    };
  }, [a, one]);

  const redraw = useCallback(() => {
    const doc = frame.current && frame.current.contentDocument;
    if (data) draw(doc, view, data);
  }, [data, view]);
  useEffect(() => { redraw(); }, [redraw]);

  const visitors = a ? a.people.map((p, i) => ({ ...p, i })).filter((p) => p.visits) : [];
  const clicked = useMemo(() => {
    if (!data) return [];
    const m = new Map();
    for (const c of data.clicks) if (c.label) { const k = `${c.kind}\u0000${c.label}`; m.set(k, { label: c.label, kind: c.kind, n: ((m.get(k) || {}).n || 0) + 1 }); }
    return [...m.values()].sort((x, y) => y.n - x.n).slice(0, 8);
  }, [data]);
  const max = data ? data.sections.reduce((m, s) => Math.max(m, s.ms), 1) : 1;
  const summary = useMemo(() => {
    if (!a || !data) return '';
    const people = one === null ? visitors : visitors.filter((p) => p.i === one);
    const visits = people.reduce((t, p) => t + p.visits, 0);
    if (!visits) return 'Nobody has opened the room yet.';
    const bits = [`${one === null ? `${people.length} ${people.length === 1 ? 'person' : 'people'}` : people[0].name} visited ${visits} time${visits === 1 ? '' : 's'}.`];
    if (data.sections[0]) bits.push(`Most time on ${data.sections[0].label} (${mins(data.sections[0].ms)}).`);
    if (clicked[0]) bits.push(`Clicked most: "${clicked[0].label}" (${clicked[0].n}).`);
    else if (!data.clicks.length) bits.push('No clicks yet.');
    return bits.join(' ');
  }, [a, data, one, visitors, clicked]);

  return (
    <dialog className="hm" ref={ref} aria-labelledby="hm-title" onClose={onClose} onCancel={onClose}>
      <div className="hm-top">
        <div>
          <p className="hm-muted">{company ? `${company} · ` : ''}{title}</p>
          <h2 id="hm-title">What they looked at</h2>
        </div>
        <button type="button" className="hm-x" aria-label="Close" onClick={() => ref.current && ref.current.close()}>×</button>
      </div>
      {err ? <p className="hm-bad">{err}</p> : null}
      {summary ? <p className="hm-summary">{summary}</p> : null}
      <div className="hm-body">
        <section className="hm-map" aria-label="Heat map of the room">
          <div className="hm-controls">
            <div role="group" aria-label="Show" className="hm-seg">
              {VIEWS.map(([k, label]) => <button key={k} type="button" aria-pressed={view === k} onClick={() => setView(k)}>{label}</button>)}
            </div>
            {visitors.length > 1 ? (
              <label className="hm-who">Who
                <select value={who} onChange={(e) => setWho(e.target.value)}>
                  <option value="">Everyone</option>
                  {visitors.map((p) => <option key={p.i} value={String(p.i)}>{p.name}</option>)}
                </select>
              </label>
            ) : null}
          </div>
          <iframe ref={frame} className="hm-frame" title="The room as customers see it" src={`/manage/rooms/${roomId}/published`} onLoad={redraw} />
          <div className="hm-legend">
            {view === 'clicks' ? <><span>Fewer clicks</span><span className="hm-ramp clicks" aria-hidden="true" /><span>More</span></>
              : view === 'scroll' ? <><span>Fewer got here</span><span className="hm-ramp scroll" aria-hidden="true" /><span>Everyone</span></>
                : <><span>Less time</span><span className="hm-ramp time" aria-hidden="true" /><span>More</span></>}
          </div>
        </section>
        <div className="hm-side">
          <section>
            <h3>Time on each part</h3>
            {data && data.sections.length ? <div className="hm-bars">{data.sections.slice(0, 12).map((s) => (
              <div key={s.section} className="hm-barrow"><span>{s.label}</span><span className="hm-bar"><span style={{ width: `${Math.max(4, Math.round((100 * s.ms) / max))}%` }} /></span><span>{mins(s.ms)}</span></div>
            ))}</div> : <p className="hm-muted">Nothing read yet.</p>}
          </section>
          <section>
            <h3>Clicked most</h3>
            {clicked.length ? <ul className="hm-list">{clicked.map((c) => <li key={c.kind + c.label}><span>{c.label}<span className="hm-muted"> · {KIND[c.kind] || 'Link'}</span></span><strong>{c.n}</strong></li>)}</ul>
              : <p className="hm-muted">No buttons or links clicked yet.</p>}
          </section>
          <section>
            <h3>Visits</h3>
            {a && a.people.length ? <ul className="hm-list">{a.people.map((p, i) => (
              <li key={i}><span><strong>{p.name}</strong><br /><span className="hm-muted">{p.visits ? `${p.visits} visit${p.visits === 1 ? '' : 's'} · ${mins(p.ms)} in all${p.device ? ` · ${p.device}` : ''} · last ${when(p.last_visit)}` : 'not opened yet'}</span></span></li>
            ))}</ul> : <p className="hm-muted">Nobody on People yet.</p>}
          </section>
          <p className="hm-muted hm-note">Only clicks, how far people scroll and time on each part are recorded, never typing. The room's footer tells visitors so.</p>
        </div>
      </div>
    </dialog>
  );
}
