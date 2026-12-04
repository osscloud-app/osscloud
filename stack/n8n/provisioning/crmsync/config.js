// Settings for the marketing -> CRM sync (settings.crmSync), with defaults.

const ids = (v) => (Array.isArray(v) ? v : String(v || '').split(/[,\s]+/))
  .map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0);
const num = (v, d) => (v === undefined || v === null || v === '' || Number.isNaN(Number(v)) ? d : Number(v));

const FREE_MAIL = ['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com',
  'ymail.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'gmx.net',
  'mail.com', 'zoho.com', 'yandex.com', 'hey.com', 'fastmail.com'];

// "Key account" -> "KEY_ACCOUNT"
const valueOf = (label) => String(label || '').trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
const labels = (v) => String(v || '').split(',').map((x) => x.trim()).filter(Boolean);

function config(settings) {
  const c = (settings && settings.crmSync) || {};
  return {
    enabled: !!c.enabled,
    dryRun: c.dryRun !== false,
    // Who gets a CRM record.
    forms: ids(c.forms),
    segments: ids(c.segments),
    minStage: num(c.minStage, null),
    tag: c.tag || 'crm',
    // Follow-up tasks.
    assignee: c.assignee || '',
    assigneeId: c.assigneeId || '',
    taskStage: num(c.taskStage, null),
    hotClicks: num(c.hotClicks, 1),
    hotOpens: num(c.hotOpens, 2),
    // CRM won stage -> marketing stage.
    wonCrmStage: c.wonCrmStage || 'CUSTOMER',
    wonStage: num(c.wonStage, null),
    // Stopping email series.
    stopCampaigns: ids(c.stopCampaigns),
    stopCategories: String(c.stopCategories || '').split(',').map((x) => x.trim()).filter(Boolean),
    stopIgnoreForms: ids(c.stopIgnoreForms),
    // Contacts emailed by a campaign in one of these categories are added.
    emailedCategories: String(c.emailedCategories || '').split(',').map((x) => x.trim()).filter(Boolean),
    // A call task for each email from those campaigns that a contact clicks.
    clickCalls: /^(1|true|yes|on)$/i.test(String(c.clickCalls || '').trim()),
    // Clicks this many seconds or less after the email was sent are skipped; 0 = off.
    scannerSeconds: num(c.scannerSeconds, 120),
    secret: c.secret || '',
    // A chat post per task (set by setup from CRM_SYNC_CHAT_CHANNEL).
    chatChannelId: c.chatChannelId || '',
    chatToken: c.chatToken || '',
    chatMention: c.chatMention || '',
    chatHost: c.chatHost || '',
    chatUrl: c.chatUrl || 'http://mattermost:8065',
    // The outstanding-tasks email: who gets it, after how many hours, and the time zone for its times.
    remindTo: String(c.remindTo || '').split(/[,\s]+/).map((x) => x.trim().toLowerCase()).filter((x) => /^[^@\s]+@[^@\s]+$/.test(x)),
    remindHours: num(c.remindHours, 48),
    timeZone: c.timeZone || 'UTC',
    // Bookings on these booking pages (event type slugs) open an opportunity.
    dealBookings: String(c.dealBookings || '').split(',').map((x) => x.trim()).filter(Boolean),
    dealStage: String(c.dealStage || 'MEETING').toUpperCase(),
    // Opportunities at this stage are closed, like won ones.
    lostCrmStage: String(c.lostCrmStage || 'LOST').toUpperCase(),
    demoStage: num(c.demoStage, null),
    bookingsUrl: c.bookingsUrl || 'http://n8n:5678/webhook/assistant-bookings',
    bookingsSecret: c.bookingsSecret || '',
    // Contact type: CRM Type options, the marketing field that holds it, and segment -> type.
    types: labels(c.types).map((label) => ({ label, value: valueOf(label) })),
    typeField: c.typeField || '',
    segmentTypes: new Map(labels(c.segmentTypes).map((x) => x.split(':')).filter((x) => x.length === 2 && Number(x[0]) > 0)
      .map(([id, label]) => [Number(id), valueOf(label)])),
    // Set by setup once the CRM has the Status (and Type) fields.
    statusReady: !!c.statusReady,
    // Email signatures read by Claude; off without a key.
    anthropicKey: c.anthropicKey || '',
    enrichDays: num(c.enrichDays, 90),
    enrichBatch: num(c.enrichBatch, 20),
    // Calling code for signature phone numbers written without one, e.g. "+1"; empty = such numbers go into the note.
    phoneCallingCode: /^\+\d{1,3}$/.test(String(c.phoneCallingCode || '').trim()) ? String(c.phoneCallingCode).trim() : '',
    typeReady: !!c.typeReady,
    // Limits.
    batch: num(c.batch, 50),
    historyDays: num(c.historyDays, 90),
    freeMail: new Set([...FREE_MAIL, ...String(c.freeMail || '').split(/[,\s]+/).filter(Boolean)].map((d) => d.toLowerCase())),
  };
}

module.exports = { config, ids, valueOf };
