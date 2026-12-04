// The CRM (Twenty) side of a room: find a deal, read its people, keep a
// "Deal room" link on it, move its stage forward, and add notes and tasks
// that show on the deal's timeline. Notes and tasks are linked the way
// Twenty's own screens link them (noteTargets / taskTargets).

const first = (d) => (d && d.data ? Object.values(d.data)[0] : null);
const rows = (d) => {
  const v = first(d);
  return Array.isArray(v) ? v : v && v.edges ? v.edges.map((e) => e.node) : [];
};
const like = (q) => `"%${String(q).replace(/["\\%_]/g, '')}%"`;
const exact = (q) => `"${String(q).replace(/["\\]/g, '')}"`;
const fullName = (n) => (n ? [n.firstName, n.lastName].filter(Boolean).join(' ') : '');
const TARGET = { person: 'targetPersonId', company: 'targetCompanyId', opportunity: 'targetOpportunityId' };
export const ROOM_FIELD = 'dealRoom';

// Text from outside the team, made literal in Markdown: punctuation is
// escaped, and so are a list marker and a line of only = or - (a heading
// underline). Web addresses are kept whole as <autolinks>, so nothing in
// them formats the text around them; with [ ] ! < escaped elsewhere they
// can't become link text or an image.
const URL_PART = /(https?:\/\/[^\s[\]<>]+)/;
const mdPlain = (t) => t.replace(/[\\`*_~[\]#>!|<]/g, '\\$&');
// A web address without trailing punctuation or an unmatched ")": what's
// cut off goes back into the text.
const trimUrl = (u) => {
  let url = u;
  let rest = '';
  for (;;) {
    const last = url.slice(-1);
    const open = (url.match(/\(/g) || []).length;
    const close = (url.match(/\)/g) || []).length;
    if (/[.,:;!?'"*_~]/.test(last) || (last === ')' && close > open)) { rest = last + rest; url = url.slice(0, -1); } else break;
  }
  return [url, rest];
};
export const mdEscape = (t) => String(t ?? '').split(URL_PART).map((part, i) => {
  if (i % 2 === 0) return mdPlain(part);
  const [url, rest] = trimUrl(part);
  return `<${url}>${mdPlain(rest)}`;
}).join('')
  .replace(/^(\s*)([-+])(\s)/gm, '$1\\$2$3').replace(/^(\s*)(\d+)\.(\s)/gm, '$1$2\\.$3').replace(/^(\s*)([=-])(?=[=-]*\s*$)/gm, '$1\\$2');

// A day's room chat as a CRM note body: names, the customer's words and the
// room's own messages escaped; replies written in Chat keep their Markdown.
// '' when there are no entries.
export function chatNoteBody(entries, { title, url }) {
  const lines = entries.map((e) => {
    const own = e.from === 'customer';
    const plain = own || !e.user;
    return `**${mdEscape(e.name)}**${own ? ' (customer)' : ''}, ${String(e.at).slice(11, 16)} UTC: ${plain ? mdEscape(e.text) : e.text}${e.context ? ` _(about: ${mdEscape(e.context)})_` : ''}`;
  });
  return lines.length ? `${lines.join('\n\n')}\n\n_From the chat in [${mdEscape(title)}](${url})_` : '';
}

export function makeCrm(app, { stageOnPublish = 'PROPOSAL', stageOnSign = 'CUSTOMER', won = ['CUSTOMER'], lost = ['LOST'], log = () => {} } = {}) {
  if (!app) return null;
  const call = app.call;
  let stageOrder = null;
  let roomField = null;
  let memberList = null;
  let memberAt = 0;

  const dealOf = (o) => ({
    id: o.id, name: o.name, stage: o.stage,
    company: o.company ? { id: o.company.id, name: o.company.name } : o.companyId ? { id: o.companyId } : null,
    contact: o.pointOfContact ? { id: o.pointOfContact.id, name: fullName(o.pointOfContact.name), email: (o.pointOfContact.emails && o.pointOfContact.emails.primaryEmail) || '' } : null,
    owner: o.owner ? { id: o.owner.id, name: fullName(o.owner.name), email: String(o.owner.userEmail || '').toLowerCase() } : null,
    amount: o.amount && o.amount.amountMicros != null ? { value: o.amount.amountMicros / 1e6, currency: o.amount.currencyCode || '' } : null,
    url: `https://${app.host}/object/opportunity/${o.id}`,
  });

  // The opportunity's stages in order, read once from the CRM's data model.
  async function stages() {
    if (stageOrder) return stageOrder;
    const r = await call('GET', '/rest/metadata/objects');
    const opp = (r.body.data || []).find((x) => x.nameSingular === 'opportunity');
    const st = opp && (opp.fields || []).find((f) => f.name === 'stage');
    stageOrder = st && st.options ? st.options.slice().sort((a, b) => a.position - b.position).map((o) => o.value) : [];
    roomField = opp ? (opp.fields || []).find((f) => f.name === ROOM_FIELD) || null : null;
    return stageOrder;
  }

  // Adds the "Deal room" link field to opportunities when it's missing.
  async function ensureRoomField() {
    await stages();
    if (roomField) return true;
    const r = await call('GET', '/rest/metadata/objects');
    const opp = (r.body.data || []).find((x) => x.nameSingular === 'opportunity');
    if (!opp) return false;
    try {
      await call('POST', '/rest/metadata/fields', { json: { objectMetadataId: opp.id, type: 'LINKS', name: ROOM_FIELD, label: 'Deal room', description: 'The deal room for this opportunity', icon: 'IconBrowser' } });
      roomField = { name: ROOM_FIELD };
      log('CRM: added the Deal room field to opportunities');
      return true;
    } catch (e) {
      log(`CRM: couldn't add the Deal room field: ${e.message}`);
      return false;
    }
  }

  async function members() {
    if (memberList && Date.now() - memberAt < 10 * 60_000) return memberList;
    const r = await call('GET', '/rest/workspaceMembers', { query: { limit: 200, depth: 0 } });
    memberList = rows(r.body).map((m) => ({ id: m.id, email: String(m.userEmail || '').toLowerCase(), name: fullName(m.name), timeZone: m.timeZone && m.timeZone !== 'system' ? m.timeZone : '' }));
    memberAt = Date.now();
    return memberList;
  }

  async function addTargeted(kind, targets, record) {
    const created = first((await call('POST', `/rest/${kind}s`, { json: record })).body);
    if (!created || !created.id) throw new Error(`The CRM didn't return the new ${kind}`);
    for (const [type, id] of Object.entries(targets)) {
      if (id) await call('POST', `/rest/${kind}Targets`, { json: { [kind + 'Id']: created.id, [TARGET[type]]: id } });
    }
    return created;
  }

  return {
    host: app.host,
    won, lost,
    stages,
    members,
    ensureRoomField,

    async searchDeals(q, n = 10) {
      const filter = q ? `name[ilike]:${like(q)}` : undefined;
      const r = await call('GET', '/rest/opportunities', { query: { limit: n, depth: 1, filter, order_by: 'updatedAt[DescNullsLast]' } });
      return rows(r.body).map(dealOf);
    },

    async deal(id) {
      const r = await call('GET', `/rest/opportunities/${encodeURIComponent(id)}`, { query: { depth: 1 }, ok: [400, 404] });
      const o = first(r.body);
      return o && o.id ? dealOf(o) : null;
    },

    // The deal's point of contact and its company's people with an email.
    async dealPeople(id) {
      const d = await this.deal(id);
      if (!d) return [];
      const out = [];
      const seen = new Set();
      const push = (p) => {
        const email = String(p.email || '').toLowerCase();
        if (!email || seen.has(email)) return;
        seen.add(email);
        out.push({ crm_person_id: p.id, name: p.name || email, email, contact: !!p.contact });
      };
      if (d.contact) push({ ...d.contact, contact: true });
      if (d.company && d.company.id) {
        const r = await call('GET', '/rest/people', { query: { limit: 30, depth: 0, filter: `companyId[eq]:${exact(d.company.id)}` } });
        for (const p of rows(r.body)) push({ id: p.id, name: fullName(p.name), email: p.emails && p.emails.primaryEmail });
      }
      return out;
    },

    async setRoomLink(id, url, label = 'Deal room') {
      if (!(await ensureRoomField())) return false;
      await call('PATCH', `/rest/opportunities/${encodeURIComponent(id)}`, { json: { [ROOM_FIELD]: { primaryLinkUrl: url, primaryLinkLabel: label } } });
      return true;
    },

    // Moves the deal to `stage` only if it's further along than where it is.
    async advance(id, stage) {
      if (!stage) return null;
      const order = await stages();
      const d = await this.deal(id);
      if (!d) return null;
      const at = order.indexOf(d.stage);
      const to = order.indexOf(stage);
      if (to < 0 || (at >= 0 && at >= to) || lost.includes(d.stage)) return null;
      await call('PATCH', `/rest/opportunities/${encodeURIComponent(id)}`, { json: { stage } });
      return { from: d.stage, to: stage };
    },
    // Sets the stage whatever it was (for a decision made in Chat); false
    // when the CRM has no such stage.
    async setStage(id, stage) {
      if (!stage || !(await stages()).includes(stage)) return false;
      await call('PATCH', `/rest/opportunities/${encodeURIComponent(id)}`, { json: { stage } });
      return true;
    },
    onPublish(id) { return this.advance(id, stageOnPublish); },
    onSign(id) { return this.advance(id, stageOnSign); },

    async note({ opportunity, person, company }, title, markdown) {
      return addTargeted('note', { opportunity, person, company }, { title: String(title).slice(0, 200), bodyV2: { markdown: String(markdown).slice(0, 20000) } });
    },
    async updateNote(noteId, markdown) {
      await call('PATCH', `/rest/notes/${encodeURIComponent(noteId)}`, { json: { bodyV2: { markdown: String(markdown).slice(0, 20000) } } });
    },

    // A task on the deal (and person), given to the member with `email`.
    async task({ opportunity, person }, { title, body = '', email = '', due = null }) {
      const who = email ? (await members()).find((m) => m.email === String(email).toLowerCase()) : null;
      const rec = { title: String(title).slice(0, 200), status: 'TODO', bodyV2: { markdown: String(body).slice(0, 5000) } };
      if (who) rec.assigneeId = who.id;
      if (due) rec.dueAt = due;
      const t = await addTargeted('task', { opportunity, person }, rec);
      return { id: t.id, assignee: who ? who.email : '' };
    },
  };
}
