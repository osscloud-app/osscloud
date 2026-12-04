// The Send proposal dialog, in the editor and the room list: who it goes to
// (the room's People with an email), Cc the sender, the subject and body
// from the sender's template, then Open in my email app (a mailto link) or
// Send from Deal rooms (one email through the workspace's email).
import { useEffect, useRef, useState } from 'react';
import { fill, firstNames } from '../../lib/proposal.mjs';
import './send-proposal.css';

// The longest mailto link made; past it, the message goes to the clipboard.
const MAILTO_MAX = 1900;

function mailtoOf(to, cc, subject, body) {
  const q = [cc.length ? `cc=${cc.map(encodeURIComponent).join(',')}` : '', `subject=${encodeURIComponent(subject)}`, body ? `body=${encodeURIComponent(body.replace(/\r?\n/g, '\r\n'))}` : ''].filter(Boolean).join('&');
  return `mailto:${to.map(encodeURIComponent).join(',')}?${q}`;
}

export function SendProposal({ roomId, title, api, onClose, onSent }) {
  const ref = useRef(null);
  const [d, setD] = useState(null);
  const [to, setTo] = useState({});
  const [ccMe, setCcMe] = useState(true);
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [edited, setEdited] = useState({ subject: false, body: false });
  const [err, setErr] = useState('');
  const [done, setDone] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const dlg = ref.current;
    if (dlg && !dlg.open) dlg.showModal();
    api('GET', `/rooms/${roomId}/proposal`).then((x) => {
      const p = x.proposal;
      setD(p);
      setTo(Object.fromEntries(p.to.map((t) => [t.email, true])));
      setSubject(p.subject);
      setBody(p.body);
    }).catch((x) => setErr(x.message));
  }, [roomId, api]);

  // The fill-ins follow who's ticked, until the text is changed by hand.
  useEffect(() => {
    if (!d) return;
    const v = { ...d.values, first_names: firstNames(d.to.filter((t) => to[t.email]).map((t) => t.name)) };
    if (!edited.subject) setSubject(fill(d.subject_template, v));
    if (!edited.body) setBody(fill(d.body_template, v));
  }, [to]);

  const chosen = d ? d.to.filter((t) => to[t.email]) : [];
  const cc = d && ccMe ? [d.me.email] : [];
  const ready = !!d && d.live && chosen.length > 0 && subject.trim() && body.trim() && !busy;
  const names = chosen.map((t) => t.name).join(', ');

  async function inApp() {
    setErr(''); setDone('');
    const emails = chosen.map((t) => t.email);
    let url = mailtoOf(emails, cc, subject, body);
    let note = `Opened in your email app for ${names}. Send it from there.`;
    if (url.length > MAILTO_MAX) {
      url = mailtoOf(emails, cc, subject, '');
      try { await navigator.clipboard.writeText(body); note = 'The message is too long for an email link, so it\'s on your clipboard: paste it into the email.'; } catch { note = 'The message is too long for an email link: copy it from here and paste it into the email.'; }
    }
    const a = document.createElement('a');
    a.href = url;
    a.click();
    setDone(note);
    try { await api('POST', `/rooms/${roomId}/proposal/send`, { via: 'email app', to: emails, cc_me: ccMe, subject, body }); if (onSent) onSent(); } catch (x) { setErr(x.message); }
  }

  async function fromRooms() {
    setBusy(true); setErr(''); setDone('');
    try {
      await api('POST', `/rooms/${roomId}/proposal/send`, { via: 'deal rooms', to: chosen.map((t) => t.email), cc_me: ccMe, subject, body });
      setDone(`Sent to ${names}.`);
      if (onSent) onSent();
    } catch (x) { setErr(x.message); }
    setBusy(false);
  }

  return (
    <dialog className="sp" ref={ref} aria-labelledby="sp-title" onClose={onClose} onCancel={onClose}>
      <form method="dialog" className="sp-form" onSubmit={(e) => e.preventDefault()}>
        <div className="sp-head">
          <h2 id="sp-title">Send proposal{title ? `: ${title}` : ''}</h2>
          <button type="button" className="sp-x" aria-label="Close" onClick={() => ref.current.close()}>×</button>
        </div>
        {!d ? <p className="sp-muted">{err ? '' : 'Loading…'}</p> : (
          <>
            {!d.live ? <p className="sp-bad" role="alert">Publish the room first: the email has its link.</p> : null}
            <fieldset className="sp-to">
              <legend>To</legend>
              {d.to.length ? d.to.map((t) => (
                <label key={t.email} className="sp-check"><input type="checkbox" checked={!!to[t.email]} onChange={(e) => setTo((x) => ({ ...x, [t.email]: e.target.checked }))} />{t.name} <span className="sp-muted">{t.email}</span></label>
              )) : <p className="sp-muted">Nobody on People has an email. Add people first.</p>}
            </fieldset>
            <label className="sp-check"><input type="checkbox" checked={ccMe} onChange={(e) => setCcMe(e.target.checked)} />Cc me <span className="sp-muted">{d.me.email}</span></label>
            <label className="sp-field">Subject<input value={subject} maxLength={200} onChange={(e) => { setSubject(e.target.value); setEdited((x) => ({ ...x, subject: true })); }} /></label>
            <label className="sp-field">Message<textarea rows={12} value={body} maxLength={10000} onChange={(e) => { setBody(e.target.value); setEdited((x) => ({ ...x, body: true })); }} /></label>
            <p className="sp-muted">Change it for this email here; your template is under Your defaults → Proposal email.</p>
          </>
        )}
        {err ? <p className="sp-bad" role="alert">{err}</p> : null}
        {done ? <p className="sp-good" role="status">{done}</p> : null}
        <div className="sp-foot">
          <button type="button" className="sp-btn" onClick={() => ref.current.close()}>{done ? 'Close' : 'Cancel'}</button>
          <button type="button" className="sp-btn" disabled={!ready} onClick={inApp}>Open in my email app</button>
          {d && d.email_on ? <button type="button" className="sp-btn primary" disabled={!ready} onClick={fromRooms}>{busy ? 'Sending…' : 'Send from Deal rooms'}</button> : null}
        </div>
        {d && d.email_on ? <p className="sp-muted">Send from Deal rooms sends one email with everyone in To{ccMe ? ' and you in Cc' : ' and a copy to you'}; replies come to you.</p> : null}
      </form>
    </dialog>
  );
}
