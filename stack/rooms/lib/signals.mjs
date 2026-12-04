// Hot signals: moments when someone should act on a room now (a customer
// opened it, asked something nobody answered, or started accepting and
// stopped). Each gives a task in the CRM to whoever is working now (the
// owner first) and a heads-up in the room's team channel in Chat. The same
// signal for the same person waits `cooldownMs` before it fires again.

import { mmEscape, teamChat } from './chat.mjs';
import { mdEscape } from './crm.mjs';

export function makeSignals({ crm, chat, team, store, log = () => {}, roomUrl = () => '', cooldownMs = 4 * 3600_000, now = () => Date.now(), ownerOf = (r) => r.owner, poolOf = () => null }) {
  const api = {
    // kind: 'open' | 'question' | 'accept'; `title` and `body` are plain
    // text. Returns who it went to, or null.
    async fire(r, kind, { person = null, title, body = '' }) {
      if (!crm && !chat) return null;
      const key = `${kind}:${person ? person.id : '-'}`;
      const last = (r.signals || {})[key];
      if (last && now() - Date.parse(last) < cooldownMs) return null;
      store.edit(r.id, (x) => { x.signals = { ...(x.signals || {}), [key]: new Date(now()).toISOString() }; });
      const owner = ownerOf(r);
      const who = team.onNow(owner.email, new Date(now()), poolOf(r));
      const forOwner = who.email === owner.email;
      const after = (name) => `[Open the room](${roomUrl(r)})${forOwner ? '' : `. ${name} has this room; you're on now.`}`;
      const text = `${body ? `${mdEscape(body)}\n\n` : ''}${after(mdEscape(owner.name))}`;
      let task = null;
      if (crm) {
        try {
          task = await crm.task({ opportunity: r.crm_opportunity_id, person: person && person.crm_person_id }, { title, body: text, email: who.email, due: new Date(now()).toISOString() });
        } catch (e) { log(`signal task ${r.id}: ${e.message}`); }
      }
      if (chat && teamChat(r)) {
        try {
          const mention = await chat.mention(who.email);
          await chat.post(r, `**${mmEscape(title)}**${mention ? ` (for ${mention})` : ''}\n${body ? `${mmEscape(body)}\n\n` : ''}${after(mmEscape(owner.name))}`, { team: true });
        } catch (e) { log(`signal post ${r.id}: ${e.message}`); }
      }
      store.appendLog(r.id, 'signals', { kind, person: person ? person.id : null, to: who.email, reason: who.reason, task: task ? task.id : null });
      log(`room ${r.id}: signal ${kind} to ${who.email} (${who.reason})`);
      return who;
    },
  };
  return api;
}
