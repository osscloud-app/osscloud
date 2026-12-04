// HTML for the customer's room, a file opened in it, the not-found page and
// the seller pages' shells. All text from a room is escaped.

import { esc, size, renderBlock, renderTop, renderBar, contextFor, designAttrs, filesOn, moneyText, day, PRIVACY } from './blocks.mjs';

export { esc };

function page({ title, body, script, scripts = [], robots = true, theme = '', attrs = {}, css = '' }) {
  const extra = Object.entries(attrs).map(([k, v]) => ` ${k}="${esc(v)}"`).join('');
  return `<!doctype html>
<html lang="en"${theme === 'light' || theme === 'dark' ? ` data-theme="${theme}"` : ''}${extra}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
${robots ? '<meta name="robots" content="noindex, nofollow">' : ''}
<title>${esc(title)}</title>
<script src="/a/theme.js"></script>
<link rel="stylesheet" href="/.oss-brand/tokens.css">
<link rel="stylesheet" href="/a/room.css">
${css ? `<link rel="stylesheet" href="${esc(css)}">` : ''}
</head>
<body>
${body}
${[script, ...scripts].filter(Boolean).map((src) => `<script src="${src}" defer></script>`).join('\n')}
</body>
</html>`;
}

const ICON = {
  pdf: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5"/></svg>',
  back: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M15 6l-6 6 6 6"/></svg>',
  down: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M12 4v11M7 10l5 5 5-5M5 20h14"/></svg>',
};

// The room as one person sees it, from the version's blocks. `url` builds
// file links; `preview` marks the seller's preview (no tracking); `css` is
// the room's own design stylesheet, when it has one.
// `live` turns on the parts that talk to the server while the room is open:
// { chat, you } for the chat box.
// An onboarding room shows tabs (Onboarding, Support, Proposal), less those
// in `hidden`; `tab` picks one, and `tabUrl(tab)` links to each. With only
// the proposal left, there's no tab bar. A signed deal with an invoice adds
// a Payment tab (`payment`, from the payment module), in any room.
// `tax`: the taxes the room's prices show, or null.
export const ROOM_TABS = [['onboarding', 'Onboarding'], ['support', 'Support'], ['payment', 'Payment'], ['proposal', 'Proposal']];
export function roomPage({ v, seller, people, newNotes = [], url, preview = false, css = '', codeUrl = null, live = {}, bookUrl = '', deal = null, acceptable = false, plan = null, planEditable = false, tab = '', tabUrl = (t) => `?tab=${t}`, closed = '', hidden = [], signable = null, previewNote = '', payment = null, payOther = '', payPoll = '', tax = null }) {
  const pageTabs = v.phase === 'onboarding' && v.pages ? ROOM_TABS.filter(([k]) => k !== 'payment' && !hidden.includes(k) && (k === 'proposal' || v.pages[k])) : [];
  const shown = payment ? ROOM_TABS.filter(([k]) => k === 'payment' || k === 'proposal' || pageTabs.some(([x]) => x === k)) : pageTabs;
  const tabs = shown.length > 1;
  const current = shown.length ? (shown.some(([k]) => k === tab) ? tab : shown[0][0]) : 'proposal';
  const content = current === 'proposal' ? v.page.content : current === 'payment' ? [] : ((v.pages[current] || {}).content || []);
  // A tab has its own contact; the design stays the proposal's.
  const tabProps = current === 'proposal' || current === 'payment' ? {} : (((v.pages[current] || {}).root || {}).props || {});
  const contact = Object.fromEntries(['contact_name', 'contact_role', 'contact_email', 'booking_url'].filter((k) => tabProps[k]).map((k) => [k, tabProps[k]]));
  const tabRoot = { props: { ...((v.page.root && v.page.root.props) || {}), ...contact } };
  // A file's viewer link carries the tab it was opened from.
  const fileUrl = (fid, view) => (view && tabs ? `${url(fid, view)}?tab=${current}` : url(fid, view));
  const ctx = { ...contextFor({ root: tabRoot, content }, { seller, company: v.company, title: v.title, people, files: filesOn(v.files, current), url: fileUrl, newNotes, codeUrl, preview, bookUrl, deal, acceptable: acceptable && current === 'proposal', plan, planEditable, tax }), invite: !preview && !!live.invite, signable, firstImage: {} };
  // What's new shows on the first hero, or above the page when there's none.
  const heroAt = content.findIndex((b) => b.type === 'hero');
  const tabBar = tabs ? `<nav class="room-tabs" aria-label="Sections of this room"><div class="wrap">${shown.map(([k, label]) => `<a href="${esc(tabUrl(k))}"${k === current ? ' aria-current="page"' : ''}>${label}</a>`).join('')}</div></nav>` : '';
  const blocks = content.map((b, i) => renderBlock(b, { ...ctx, newNotes: i === heroAt ? newNotes : [] })).join('\n');
  const notes = heroAt < 0 && newNotes.length ? `<div class="wrap"><div class="new-card flat"><span class="dot" aria-hidden="true"></span><span><strong>New since your last visit:</strong> ${esc(newNotes.join(' · '))}</span></div></div>` : '';
  // The notes, top bar and tabs stick to the top together.
  const body = `<div class="head">${preview ? `<div class="preview-flag">${esc(previewNote || 'Preview: what the customer sees. Nothing is tracked.')}</div>` : ''}${closed ? `<div class="preview-flag closed-flag" role="status">${esc(closed)}</div>` : ''}
${renderTop({ root: tabRoot, content }, ctx)}
${tabBar}</div>
<main data-room-version="${v.version}">
${notes}${blocks}
${closed && !live.chat && !preview ? `<section class="closed"><div class="wrap">${lateForm({ seller, contact: '' })}</div></section>` : ''}
${current === 'support' && live.support && !preview ? supportBox({ seller }) : ''}
${current === 'payment' && payment ? paymentBox({ payment, other: payOther, poll: preview ? '' : payPoll }) : ''}
<p class="privacy">${PRIVACY}</p>
</main>
${renderBar({ root: tabRoot, content }, ctx)}
${live.chat ? chatBox({ seller, you: live.you, me: live.me, unread: live.unread, preview }) : ''}
${acceptable ? acceptDialog({ seller, you: live.you, email: live.email, earlier: live.earlier }) : ''}
${!preview && live.invite ? inviteDialog({ seller }) : ''}`;
  const root = (v.page.root && v.page.root.props) || {};
  const scripts = ['/a/room-app.js'];
  return page({ title: `${v.title} · ${seller}`, body, script: preview ? '/a/brand.js' : '/a/room.js', scripts, theme: root.theme || '', attrs: designAttrs(root), css });
}

// Invite a colleague: their name and email; they get the room link.
function inviteDialog({ seller }) {
  return `<dialog class="accept" id="invite">
  <form method="dialog" class="accept-form">
    <h2>Invite a colleague</h2>
    <p class="muted">They get the room link by email. Someone at your company's email address is added straight away; anyone else is added once ${esc(seller)} approves.</p>
    <label>Their name<input name="name" required maxlength="100" autocomplete="off"></label>
    <label>Their work email<input name="email" type="email" required maxlength="200" autocomplete="off"></label>
    <p class="accept-error" role="alert" hidden></p>
    <p class="invite-done" role="status" hidden></p>
    <div class="accept-actions"><button type="button" class="btn" value="cancel" data-close>Close</button><button type="submit" class="btn primary" value="go">Send the invitation</button></div>
  </form>
</dialog>`;
}

// The Accept dialog: who signs, then on to the agreement.
function acceptDialog({ seller, you, email, earlier = false }) {
  return `<dialog class="accept" id="accept">
  <form method="dialog" class="accept-form">
    <h2>Accept and sign</h2>
    <p class="muted">You'll sign ${esc(seller)}'s agreement for what you chose. ${esc(seller)} gets a copy, and so do you. We email you a code first to check it's you.</p>
    <p class="accept-choice"></p>
    ${earlier ? '<p class="muted">An earlier agreement is still being checked. If it was signed, it stands.</p>' : ''}
    <label>Your name<input name="name" required maxlength="100" value="${esc(you || '')}" autocomplete="name"></label>
    <label>Your work email<input name="email" type="email" required maxlength="200" value="${esc(email || '')}" autocomplete="email"></label>
    <label>Your role (optional)<input name="title" maxlength="100" autocomplete="organization-title"></label>
    <div class="accept-code" hidden>
      <p class="accept-code-sent" role="status"></p>
      <label>The 6-digit code from the email<input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]*" maxlength="7"></label>
      <button type="button" class="btn-link" data-code-again>Send another code</button>
    </div>
    <p class="accept-error" role="alert" hidden></p>
    <div class="accept-actions"><button type="button" class="btn" value="cancel" data-close>Cancel</button><button type="submit" class="btn primary" value="go">Continue to sign</button></div>
  </form>
</dialog>`;
}

// The chat box: a button that opens a conversation with the team. In the
// seller's preview it opens and closes, and sends nothing.
function chatBox({ seller, you, me, unread = 0, preview = false }) {
  const off = preview ? ' disabled' : '';
  return `<div class="chat" id="chat" data-you="${esc(you || '')}" data-me="${esc(me || '')}" data-unread="${Number(unread) || 0}"${preview ? ' data-preview' : ''}>
  <button type="button" class="chat-open" aria-controls="chat-panel" aria-expanded="false"><svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M21 12a8 8 0 0 1-11.8 7L4 20l1.1-4.6A8 8 0 1 1 21 12z"/></svg><span>Message ${esc(seller)}</span><span class="chat-count" hidden></span></button>
  <section class="chat-panel" id="chat-panel" role="dialog" aria-label="Messages with ${esc(seller)}" hidden>
    <header><strong>Messages with ${esc(seller)}</strong><button type="button" class="chat-close" aria-label="Close">×</button></header>
    <div class="chat-log" role="log" aria-live="polite" aria-label="Messages" tabindex="0"><p class="chat-empty">${preview ? 'Preview: customers write here, and their messages go to the room\'s Chat channel. Nothing is sent from the preview.' : 'Ask anything about this proposal. Everyone from your company in this room sees this conversation.'}</p></div>
    <p class="chat-context" hidden><span></span><button type="button" class="chat-context-x" aria-label="Remove">×</button></p>
    <form class="chat-form">
      <div class="chat-compose">
        <label class="sr" for="chat-text">Your message</label>
        <textarea id="chat-text" rows="1" maxlength="4000" placeholder="Write a message"${off}></textarea>
        <div class="emoji-pop" role="dialog" aria-label="Emoji" hidden><input class="emoji-find" type="search" placeholder="Search emoji" aria-label="Search emoji"><div class="emoji-tabs" role="tablist"></div><div class="emoji-grid" role="listbox" aria-label="Emoji"></div></div>
        <div class="chat-tools">
          <label class="chat-attach" title="Send a file (up to 100 MB)"><input type="file" class="sr"${off}><svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" d="M21 11.5l-8.6 8.6a5 5 0 0 1-7.1-7.1l8.6-8.6a3.5 3.5 0 0 1 5 5l-8.6 8.6a2 2 0 0 1-2.8-2.8l7.9-7.9"/></svg><span class="sr">Send a file</span></label>
          <button type="button" class="chat-emoji" aria-label="Add an emoji" aria-expanded="false"${off}><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="1.8"/><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" d="M8.5 14.5a4.5 4.5 0 0 0 7 0M9 9.5h.01M15 9.5h.01"/></svg></button>
          <span class="chat-tools-gap"></span>
          <button type="submit" class="chat-send" aria-label="Send" disabled><svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M12 19V5M6 11l6-6 6 6"/></svg></button>
        </div>
      </div>
    </form>
  </section>
</div>`;
}

// One PDF opened inside the room, drawn page by page (viewer.js, PDF.js).
// With `live.chat`, each page can be asked about in the room's chat.
export function viewerPage({ v, file, seller, back, raw, live = {} }) {
  const body = `<div class="viewer">
  <header class="viewer-top">
    <a class="icon-btn" href="${back}" aria-label="Back to the room">${ICON.back}</a>
    <div class="viewer-title"><strong>${esc(file.title)}</strong><span class="muted">PDF · ${esc(size(file.size))} · ${esc(v.company)} and ${esc(seller)} · <span id="pdf-status">Loading…</span></span></div>
    <a class="btn" href="${raw}?download=1">${ICON.down}Download</a>
  </header>
  <div id="pdf" class="pdf-pages" data-src="${raw}" data-file="${esc(file.id)}" data-title="${esc(file.title)}"${live.chat ? ' data-ask' : ''}></div>
  <p class="viewer-fallback" id="pdf-fallback" hidden>Not showing? <a href="${raw}" target="_blank" rel="noopener">Open the PDF</a></p>
  <p class="viewer-slow" id="pdf-slow">Taking a while? <a href="${raw}" target="_blank" rel="noopener">Open the PDF</a> or <a href="${raw}?download=1">download it</a>.</p>
</div>
${live.chat ? chatBox({ seller, you: live.you, me: live.me }) : ''}`;
  return page({ title: `${file.title} · ${v.title}`, body, script: '/a/brand.js', scripts: ['/a/viewer.js', ...(live.chat ? ['/a/room-app.js'] : [])] });
}

// The Support tab's questions to the help desk, and the team's answers.
function supportBox({ seller }) {
  return `<section class="blk support-ask" id="support-ask"><div class="wrap">
  <h2 class="h">Ask support</h2>
  <p class="muted">Your question goes to ${esc(seller)}'s support team. Answers show here and come to you by email.</p>
  <div class="support-log" aria-live="polite"></div>
  <form class="support-form" id="support-form">
    <label class="sr" for="support-text">Your question</label>
    <textarea id="support-text" rows="3" maxlength="4000" required placeholder="What do you need help with?"></textarea>
    <button class="btn primary" type="submit">Send to support</button>
    <p class="msg-error" role="alert" hidden></p>
  </form>
</div></section>`;
}

// The Payment tab: the invoice, where its payment stands, Pay now (the
// payment page in a new tab), the PDF and other ways to pay. `poll`: the
// address the page asks for the state while payment is due.
const PAY_STATE = {
  awaiting: ['Awaiting payment', ''],
  processing: ['Processing', 'Your bank payment is on its way. It can take a few business days to clear.'],
  partial: ['Partly paid', ''],
  paid: ['Paid', 'Thank you: this invoice is paid in full.'],
  failed: ['Payment failed', 'The last payment didn\'t go through. You can pay again below.'],
  cancelled: ['Cancelled', 'This invoice was cancelled. Message us if that\'s unexpected.'],
};
function paymentBox({ payment: p, other = '', poll = '' }) {
  const money = (n) => moneyText(n, p.currency);
  const [label, about] = PAY_STATE[p.state] || PAY_STATE.awaiting;
  const detail = p.state === 'partial' ? `${money(p.settled)} paid, ${money(p.owing)} still owing.` : p.state === 'awaiting' && p.due_date ? `Due ${day(p.due_date)}.` : about;
  const rows = p.lines.map((l) => `<tr><td><strong>${esc(l.name)}</strong>${l.notes ? `<div class="muted small">${esc(l.notes)}</div>` : ''}</td><td class="amt">${money(l.amount)}</td></tr>`).join('');
  const taxRows = p.taxes.map((t) => `<tr><td>${esc(t.name)} (${esc(String(t.rate))}%)</td><td class="amt">${money(t.amount)}</td></tr>`).join('');
  const paidRows = p.settled > 0 && p.state !== 'paid' ? `<tr><td>Paid so far</td><td class="amt">${money(p.settled)}</td></tr><tr><td><strong>Still owing</strong></td><td class="amt">${money(p.owing)}</td></tr>` : '';
  const paras = (t) => String(t).split(/\n{2,}/).map((x) => `<p>${esc(x.trim()).replace(/\n/g, '<br>')}</p>`).join('');
  const due = p.owing > 0 && p.state !== 'cancelled';
  return `<section class="blk pay-tab" id="payment"${poll && !['paid', 'cancelled'].includes(p.state) ? ` data-pay-poll="${esc(poll)}" data-pay-state="${esc(p.state)}"` : ''}><div class="wrap">
  <h2 class="h">Invoice ${esc(p.number)}</h2>
  <p class="pay-state pay-${esc(p.state)}" role="status"><span class="pill">${esc(label)}</span>${detail ? ` ${esc(detail)}` : ''}</p>
  <div class="card"><table class="lines"><tbody>${rows}${taxRows}<tr><td><strong>Total${p.currency ? ` (${esc(p.currency)})` : ''}</strong></td><td class="amt">${money(p.amount)}</td></tr>${paidRows}</tbody></table>
  <p class="muted small">${p.date ? `Dated ${esc(day(p.date))}. ` : ''}${p.due_date ? `Due ${esc(day(p.due_date))}.` : ''}</p></div>
  <p class="pay-actions">${p.pay_url ? `<a class="btn primary" href="${esc(p.pay_url)}" target="_blank" rel="noopener">Pay now</a> ` : ''}${p.pdf_url ? `<a class="btn" href="${esc(p.pdf_url)}">Download the invoice (PDF)</a>` : ''}</p>
  ${p.pay_url ? '<p class="muted small">Pay now opens the payment page in a new tab. This page shows the payment once it comes through.</p>' : ''}
  ${other && due && p.state !== 'processing' ? `<div class="pay-other"><h3>Other ways to pay</h3><div class="prose">${paras(other)}</div><p class="muted small">Put invoice number ${esc(p.number)} with your payment. It shows here once the team records it.</p></div>` : ''}
</div></section>`;
}

// A box for a message to the team, in a closed room.
function lateForm({ seller, contact }) {
  return `<form class="late-form" id="late"><label for="late-text">A message for ${esc(seller)}</label><textarea id="late-text" rows="4" maxlength="4000" required placeholder="Write a message"></textarea><button class="btn primary" type="submit">Send</button><p class="late-done" role="status" hidden>Sent. ${esc(contact || 'The team')} will get back to you.</p><p class="msg-error" role="alert" hidden></p></form>`;
}

// A closed room: who to contact, and a box for a message to the team.
export function closedPage({ title, seller, company, you, contact = {}, canWrite = false }) {
  return page({
    title: `${title} · ${seller}`,
    script: canWrite ? '/a/room-app.js' : '',
    body: `<div class="gone closed">
  <h1>This room is closed</h1>
  <p class="muted">${esc(seller)} closed the room for ${esc(company || 'you')}. You can still reach the team.</p>
  ${canWrite ? lateForm({ seller, contact: contact.name }) : ''}
  ${contact.email ? `<p class="muted">Or email <a href="mailto:${esc(contact.email)}">${esc(contact.name || contact.email)}</a>.</p>` : ''}
</div>`,
  });
}

// The room link in a browser that isn't in the room yet: the seller and a
// box for a work email. Nothing of the room shows.
export function entryPage({ seller, owner = '', closed = false }) {
  return page({
    title: seller,
    script: '/a/room-app.js',
    body: `<main class="gone entry">
  <h1>${esc(seller)}</h1>
  <p class="muted">${closed ? `This room from ${esc(seller)} is closed. People in it can still read it and message the team.` : `${owner ? `${esc(owner)} from ${esc(seller)} shared a room with you` : `${esc(seller)} shared a room with you`}: the proposal, files and the conversation with the team.`}</p>
  <form class="late-form" id="enter" novalidate>
    <label for="enter-email">Enter your work email</label>
    <input id="enter-email" name="email" type="email" inputmode="email" autocomplete="email" required maxlength="200" aria-describedby="enter-help">
    <button class="btn primary" type="submit">Continue</button>
    <p class="late-done" role="status" hidden></p>
    <p class="msg-error" role="alert" hidden></p>
  </form>
  <p class="muted small" id="enter-help">Use the address ${esc(seller)} has for you. This browser is remembered afterwards, and ${esc(seller)} sees each visit's browser and rough place.</p>
</main>`,
  });
}

// A person's own link: one button takes the browser into the room
// (room-app.js presses it).
export function openingPage({ seller, action }) {
  return page({
    title: seller,
    script: '/a/room-app.js',
    body: `<main class="gone entry"><h1>${esc(seller)}</h1><form method="post" action="${esc(action)}" id="open-room"><button class="btn primary" type="submit">Open the room</button></form></main>`,
  });
}

// A second browser for someone on People: a code emailed to them first.
// Shows the seller and the masked address, not the room.
export function verifyPage({ seller, to, signed = false }) {
  return page({
    title: seller,
    script: '/a/room-app.js',
    body: `<main class="gone verify">
  <h1>Check it's you</h1>
  <p class="muted">${signed ? 'Thanks for signing. ' : ''}You've opened ${esc(seller)}'s room in another browser. To ${signed ? 'see it' : 'open it'} here too, we'll email a code to <strong>${esc(to)}</strong>.</p>
  <form class="late-form" id="verify">
    <button class="btn primary" type="button" id="verify-send">Email me a code</button>
    <div class="verify-code" hidden>
      <label for="verify-code">The 6-digit code from the email</label>
      <input id="verify-code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]*" maxlength="7" required>
      <button class="btn primary" type="submit">Open the room</button>
      <button class="btn-link" type="button" id="verify-again">Send another code</button>
    </div>
    <p class="late-done" role="status" hidden></p>
    <p class="msg-error" role="alert" hidden></p>
  </form>
  <p class="muted small">Not your email? <button class="btn-link" type="button" id="verify-other">Use another email</button></p>
</main>`,
  });
}

// A signed copy that hasn't come from Sign yet.
export function preparingPage({ room = '' } = {}) {
  return page({
    title: 'Your signed copy',
    body: `<div class="gone"><h1>Your signed copy is being prepared</h1><p class="muted">The agreement is signed. This link works once the copy is ready; try again in a few minutes.</p>${room ? `<p><a href="${esc(room)}">Back to the room</a></p>` : ''}</div>`,
  });
}

export function notFoundPage() {
  return page({
    title: 'This link has expired',
    body: `<div class="gone"><h1>This link isn't working</h1><p class="muted">The room may have closed, or the link was replaced. Ask the person who sent it for a new one.</p></div>`,
  });
}

// A signed-in person who may not manage rooms.
export function noAccessPage() {
  return page({
    title: 'No access to Deal rooms',
    body: `<div class="gone"><h1>Deal rooms are for the sales team</h1><p class="muted">They're open to people with the CRM. Ask your workspace admin to give you the CRM in People.</p></div>`,
  });
}

// The person's kept Appearance on a staff page's <html>, which tokens.css follows.
const lookAttr = (mode) => (['auto', 'light', 'dark'].includes(mode) ? ` data-oss-appearance="${mode}"` : '');

// The room list: a shell that /a/manage.js fills from /api.
export function managePage({ title, user, appearance = null }) {
  return `<!doctype html>
<html lang="en"${lookAttr(appearance)}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(title)}</title>
<link rel="stylesheet" href="/a/tokens.css">
<link rel="stylesheet" href="/.oss-brand/tokens.css">
<link rel="stylesheet" href="/a/manage.css">
</head>
<body data-user="${esc(user)}">
<main id="app"><p class="sub">Loading…</p></main>
<script src="/a/manage.js" defer></script>
</body>
</html>`;
}

// One room's page editor: a shell that /a/editor.js (Puck) fills from /api.
export function editorPage({ title, roomId, user, seller, appearance = null }) {
  return `<!doctype html>
<html lang="en"${lookAttr(appearance)}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(title)}</title>
<link rel="stylesheet" href="/a/tokens.css">
<link rel="stylesheet" href="/.oss-brand/tokens.css">
<link rel="stylesheet" href="/a/editor.css">
</head>
<body class="ed-body" data-room="${esc(roomId)}" data-user="${esc(user)}" data-seller="${esc(seller)}">
<div id="editor"><p class="ed-loading">Loading the editor…</p></div>
<script src="/a/editor.js" defer></script>
</body>
</html>`;
}
