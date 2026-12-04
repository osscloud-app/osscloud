// Support questions from a room's Support tab, answered in the help desk
// (Libredesk). Each person's first question starts a conversation in the
// help desk's email inbox with them as the contact; later ones are added to
// it. The help desk emails the team's answers; its message webhook brings
// them back to the room too.

import crypto from 'node:crypto';

const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const html = (text) => String(text).split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('');
const plain = (h) => String(h || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>\s*<p>/gi, '\n\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').trim();

// Whether a webhook body was signed with `secret` (X-Libredesk-Signature).
export function signedBy(body, signature, secret) {
  if (!secret || !signature) return false;
  const want = 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
  return want.length === String(signature).length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(String(signature)));
}

export function makeSupport({ app, store, log = () => {}, onAnswer = () => {} }) {
  if (!app) return null;
  const call = app.call;

  const api = {
    // A person's support conversation in the room: their questions and the
    // team's answers, oldest first.
    history(r, person) {
      return store.readLog(r.id, 'support', { limit: 500 }).filter((e) => e.person === person.id);
    },

    async ask(r, person, text) {
      const body = String(text || '').trim().slice(0, 4000);
      if (!body) throw Object.assign(new Error('Write your question first.'), { user: true });
      if (!person.email) throw Object.assign(new Error('Support needs your email: ask the team to add it.'), { user: true });
      const conv = ((r.support || {})[person.id] || {}).uuid;
      if (conv) {
        await call('POST', `/api/v1/conversations/${encodeURIComponent(conv)}/messages`, { json: { message: html(body), sender_type: 'contact', private: false } });
      } else {
        const [first, ...rest] = person.name.split(/\s+/);
        const d = (await call('POST', '/api/v1/conversations', { json: {
          inbox_id: app.inbox, contact_email: person.email, first_name: first || person.name, last_name: rest.join(' '),
          subject: `${r.company || r.title}: ${body.split('\n')[0].slice(0, 80)}`, content: html(body), initiator: 'contact', reuse_contact: true,
        } })).body;
        const uuid = d && d.data && (d.data.uuid || (d.data.conversation && d.data.conversation.uuid));
        if (!uuid) throw new Error('the help desk didn\'t return the conversation');
        store.edit(r.id, (x) => { x.support = { ...(x.support || {}), [person.id]: { uuid, at: store.now() } }; });
        log(`room ${r.id}: support conversation ${uuid} for ${person.id}`);
      }
      const entry = { id: crypto.randomBytes(6).toString('hex'), from: 'customer', person: person.id, name: person.name, text: body };
      store.appendLog(r.id, 'support', entry);
      return { ...entry, at: store.now() };
    },

    // A new conversation in the help desk's inbox with this person as its
    // contact.
    async notice({ email, name, subject, text }) {
      const [first, ...rest] = String(name || email).split(/\s+/);
      const d = (await call('POST', '/api/v1/conversations', { json: {
        inbox_id: app.inbox, contact_email: email, first_name: first || String(email), last_name: rest.join(' '),
        subject: String(subject).slice(0, 200), content: html(text), initiator: 'contact', reuse_contact: true,
      } })).body;
      const uuid = d && d.data && (d.data.uuid || (d.data.conversation && d.data.conversation.uuid));
      log(`help desk conversation ${uuid || '?'}: ${subject}`);
      return uuid || null;
    },

    // A help desk message webhook: a team answer (not a private note) in a
    // room's conversation is kept for the person who asked.
    received(payload) {
      const m = payload && payload.payload;
      if (!payload || payload.event !== 'message.created' || !m || m.private || m.sender_type !== 'agent' || m.type === 'activity') return null;
      for (const r of store.list()) {
        const hit = Object.entries(r.support || {}).find(([, v]) => v.uuid === m.conversation_uuid);
        if (!hit) continue;
        const author = [m.author && m.author.first_name, m.author && m.author.last_name].filter(Boolean).join(' ');
        const name = !author || author === 'System' ? 'Support' : author;
        const entry = { id: String(m.uuid || crypto.randomBytes(6).toString('hex')), from: 'support', person: hit[0], name, text: plain(m.text_content || m.content).slice(0, 8000) };
        if (store.readLog(r.id, 'support', { limit: 2000 }).some((e) => e.id === entry.id)) return null;
        store.appendLog(r.id, 'support', entry);
        onAnswer(r, hit[0], { ...entry, at: store.now() });
        return entry;
      }
      return null;
    },
  };
  return api;
}
