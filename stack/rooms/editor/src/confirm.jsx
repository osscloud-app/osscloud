// A styled "are you sure" dialog: a title, a few lines, Cancel and one action.
import { useEffect, useRef, useState } from 'react';
import './send-proposal.css';

export function Confirm({ title, lines = [], action, danger = false, onConfirm, onClose }) {
  const ref = useRef(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const dlg = ref.current;
    if (dlg && !dlg.open) dlg.showModal();
  }, []);
  async function go() {
    setBusy(true);
    const done = await onConfirm();
    if (done === false) { setBusy(false); return; }
    if (ref.current && ref.current.open) ref.current.close();
  }
  return (
    <dialog className="sp sp-confirm" ref={ref} aria-labelledby="cf-title" aria-describedby="cf-text" onClose={onClose} onCancel={onClose}>
      <form method="dialog" className="sp-form" onSubmit={(e) => e.preventDefault()}>
        <div className="sp-head">
          <h2 id="cf-title">{title}</h2>
          <button type="button" className="sp-x" aria-label="Close" onClick={() => ref.current.close()}>×</button>
        </div>
        <div id="cf-text" className="sp-lines">{lines.map((l, i) => <p key={i} className={i === 0 ? 'sp-warn' : 'sp-muted'}>{l}</p>)}</div>
        <div className="sp-foot">
          <button type="button" className="sp-btn" autoFocus onClick={() => ref.current.close()}>Cancel</button>
          <button type="button" className={`sp-btn ${danger ? 'danger' : 'primary'}`} disabled={busy} onClick={go}>{busy ? 'Working…' : action}</button>
        </div>
      </form>
    </dialog>
  );
}
