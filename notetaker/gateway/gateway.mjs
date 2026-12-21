// Notetaker gateway: the one public part of the notetaker.
// One file, no npm dependencies, on the stock Node image.
//
// Workspace launchers call /gw/* through their own Caddy, which adds the
// workspace's key and the signed-in person (from Authentik forward-auth):
//   X-Notetaker-Workspace  workspace id (e.g. acme)
//   X-Notetaker-Key        that workspace's key (notetaker/workspaces.json
//                          holds its SHA-256)
//   X-Person-Email, X-Person-Name
// Zoom sends people back to /zoom/callback after "Allow"; who they are comes
// from the signed, short-lived `state` this gateway created for them.
// Each workspace's Cal.com posts its bookings to /calcom/<workspace>, signed
// with that workspace's own secret (X-Cal-Signature-256): a booking with a
// Meet or Zoom link gets a bot scheduled for its start time.
// Share links (/gw/share/*): a meeting's owner can let people outside the
// workspace watch it. Those calls come through the workspace's Caddy outside
// its sign-in gate, with the workspace's key but never a person
// (X-Notetaker-Share marks them); the link's own token is the proof.
//
// Each workspace is one Attendee project with its own API key, so one
// workspace never sees another's meetings or Zoom connections.
//
// After a meeting (processMeetings): Attendee re-transcribes each speaker's
// audio through the local Whisper server (whisper.cpp), via this gateway's
// internal port (TRANSCRIBE_PORT, only on the notetaker network); the
// transcript text goes to Claude for a summary, action items and chapters;
// then the CRM note and a recap email to the person who sent the notetaker.
// Audio and video never leave this server; only transcript text goes to
// Anthropic.
//
// Phone calls (calls.mjs): the call server (phone/) leaves each finished call
// in CALLS_DIR; each becomes a meeting of the seller's (id call_…), goes
// through the same transcript, summary and CRM note steps, and gets a
// coaching scorecard only the seller and phone admins see. /gw/phone gives a
// seller's browser panel its line login (phone.json, from phone-sync.sh).

import { createServer, request as httpRequest } from 'node:http';
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, unlinkSync, readdirSync, statSync, createReadStream, openAsBlob } from 'node:fs';
import { CALL_ID, parseCall, callStatus, prettyNumber, localDigits, mergeSides, talkStats, SCORECARD_SCHEMA, DEFAULT_PLAYBOOK, scorecardSystem, normalizeScorecard, GUIDE_SCHEMA, GUIDE_SYSTEM, normalizeGuide, PLAYBOOK_MAX, progressSchema, progressSystem, normalizeProgress, callHistory, historyText, progressFromSummary, NAMES_RULE } from './calls.mjs';
import { openStore } from './store.mjs';
import { Readable } from 'node:stream';
import { connect as netConnect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';

// GATEWAY_PORT / GATEWAY_TRANSCRIBE_PORT: only for tests outside the container.
const PORT = Number(process.env.GATEWAY_PORT) || 8080;
const TRANSCRIBE_PORT = Number(process.env.GATEWAY_TRANSCRIBE_PORT) || 8081;
const HOST = process.env.NOTETAKER_HOST || '';
const ATTENDEE = (process.env.ATTENDEE_URL || 'http://attendee-app:8000').replace(/\/$/, '');
// The server's own Zoom app, for workspaces without one of their own.
const ZOOM_CLIENT_ID = process.env.ZOOM_CLIENT_ID || '';
const STATE_SECRET = process.env.STATE_SECRET || '';
// GATEWAY_APP_DIR / GATEWAY_DATA_DIR: only for tests outside the container.
const APP_DIR = process.env.GATEWAY_APP_DIR || '/app';
const DATA_DIR = process.env.GATEWAY_DATA_DIR || '/data';
const WORKSPACES_FILE = `${APP_DIR}/workspaces.json`;
const STATE_FILE = `${DATA_DIR}/state.json`;
const MEETINGS_DIR = `${DATA_DIR}/meetings`;
const REDIRECT_URI = `https://${HOST}/zoom/callback`;
const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_BOTS_CACHED = Number(process.env.GATEWAY_CACHED_PER_PERSON) || 200; // per person in state.json, newest first; all are in the store
const MAX_LISTED = 20; // shown on the Notetaker page
const MAX_ACTIVE_PER_PERSON = 2;
// Whisper (whisper.cpp's server, OpenAI-style API, reachable only from here)
// and the token Attendee sends with each piece of audio (its custom_async
// transcription settings).
const WHISPER_URL = (process.env.WHISPER_URL || 'http://whisper:8000').replace(/\/$/, '');
const FRAMES_URL = (process.env.FRAMES_URL || 'http://frames:8090').replace(/\/$/, '');
const WHISPER_MODEL = process.env.WHISPER_MODEL || 'whisper.cpp'; // only for the log
const LANGUAGE = (process.env.NOTETAKER_LANGUAGE ?? 'en').trim(); // empty: Whisper guesses per clip
const TRANSCRIBE_TOKEN = createHmac('sha256', STATE_SECRET).update('notetaker-transcribe').digest('hex');
// Summaries (Claude). Without a key, meetings still get a transcript.
const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY || '';
const ANTHROPIC_URL = (process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/$/, '');
const SUMMARY_MODEL = process.env.NOTETAKER_SUMMARY_MODEL || 'claude-opus-5-5';
// How long after a meeting ends the gateway waits for its transcript before filing
// the note and sending the recap without it.
const TRANSCRIPT_WAIT_MS = 3 * 3600_000;
const AUDIO_KEPT_MS = 20 * 3600_000; // Attendee clears per-speaker audio after a day

if (!HOST || STATE_SECRET.length < 32) {
  console.error('NOTETAKER_HOST and a 32+ character STATE_SECRET are required');
  process.exit(1);
}

// --- config and state ------------------------------------------------------

function loadWorkspaces() {
  try {
    return JSON.parse(readFileSync(WORKSPACES_FILE, 'utf8'));
  } catch (e) {
    console.error('workspaces.json unreadable:', e.message);
    return {};
  }
}
let workspaces = loadWorkspaces();
// Phone lines' browser logins per workspace (phone-sync.sh writes phone.json).
const PHONE_FILE = `${APP_DIR}/phone.json`;
const CALLS_DIR = process.env.GATEWAY_CALLS_DIR || '/calls';
function loadPhone() {
  try { return JSON.parse(readFileSync(PHONE_FILE, 'utf8')); } catch { return {}; }
}
let phone = loadPhone();
// notetaker-sync.sh rewrites the file in place; pick that up without a restart.
setInterval(() => { workspaces = loadWorkspaces(); phone = loadPhone(); }, 60_000).unref();

// people: who has the notetaker (seen through their workspace's Caddy) and
// whether their Booking meetings are joined automatically.
let state = { connections: {}, bots: {}, people: {} };
if (existsSync(STATE_FILE)) {
  try { state = { connections: {}, bots: {}, people: {}, ...JSON.parse(readFileSync(STATE_FILE, 'utf8')) }; } catch (e) { console.error('state.json unreadable, starting empty:', e.message); }
}
// Every meeting and call, also the ones state.json no longer holds
// (store.mjs). Each save writes the items that changed since the last one.
const store = openStore(`${DATA_DIR}/conversations.db`);
const synced = new Map(); // id -> the JSON last written to the store
function syncStore() {
  const rows = [];
  for (const [k, list] of Object.entries(state.bots)) {
    const [ws, owner] = k.split('|');
    for (const b of list) {
      const j = JSON.stringify(b);
      if (synced.get(b.id) === j) continue;
      synced.set(b.id, j);
      rows.push([ws, owner, b, meetingTitle(b)]);
    }
  }
  if (rows.length) store.putMany(rows);
}
function save() {
  const tmp = STATE_FILE + '.tmp';
  writeFileSync(tmp, JSON.stringify(state, null, 1));
  renameSync(tmp, STATE_FILE);
  try { syncStore(); } catch (e) { console.error('store sync failed', e.message); }
}
const personKey = (ws, email) => `${ws}|${email}`;

// Each recorded meeting's transcript and summary: /data/meetings/<bot id>.json
// ({ lines: [{ t, s, text }], summary, durationS }). Kept out of state.json.
mkdirSync(MEETINGS_DIR, { recursive: true });
// One JPEG frame per recorded meeting, for the meetings home.
const THUMBS_DIR = `${DATA_DIR}/thumbs`;
mkdirSync(THUMBS_DIR, { recursive: true });
const BOT_ID = /^bot_[A-Za-z0-9]{8,40}$/;
const isId = (id) => BOT_ID.test(id) || CALL_ID.test(id);
// A meeting or call id in a path.
const ID_RE = '(?:bot_[A-Za-z0-9]{8,40}|call_[a-z0-9-]{1,31}_[0-9]{14}_[0-9]{1,24})';
const meetingPath = (id) => { if (!isId(id)) throw new Error('bad bot id'); return `${MEETINGS_DIR}/${id}.json`; };
const thumbPath = (id) => { if (!isId(id)) throw new Error('bad bot id'); return `${THUMBS_DIR}/${id}.jpg`; };
// A call's files in the call server's folder: '' (the mix), -us, -them, -vm, .json.
const callFile = (wsId, id, part = '', ext = '.wav') => {
  if (!CALL_ID.test(id) || !/^[a-z0-9-]{1,31}$/.test(wsId)) throw new Error('bad call id');
  return `${CALLS_DIR}/${wsId}/${id}${part}${ext}`;
};
const isCall = (b) => b?.kind === 'call';
const callFiles = (wsId, id) => [callFile(wsId, id), callFile(wsId, id, '-us'), callFile(wsId, id, '-them'), callFile(wsId, id, '-vm'), callFile(wsId, id, '', '.json'), callFile(wsId, id, '.done', '.json')];
function loadMeeting(id) {
  try { return JSON.parse(readFileSync(meetingPath(id), 'utf8')); } catch { return null; }
}
// Meetings deleted while a step for them may still be running: never write
// their files again.
const deletedIds = new Set();
function saveMeeting(id, m) {
  if (deletedIds.has(id)) return;
  const p = meetingPath(id), tmp = p + '.tmp';
  writeFileSync(tmp, JSON.stringify(m));
  renameSync(tmp, p);
  if (m.lines?.length) { try { syncStore(); store.setText(id, m.lines); } catch (e) { console.error('store text failed', id, e.message); } }
}
// Keep a person's newest MAX_BOTS_CACHED finished items in state.json; older
// ones stay in the store.
function keepNewest(k, list) {
  const [ws, owner] = k.split('|');
  const keep = [], drop = [];
  list.forEach((b, i) => (i < MAX_BOTS_CACHED || !b.done ? keep : drop).push(b));
  if (drop.length) {
    store.putMany(drop.map((b) => [ws, owner, b, meetingTitle(b)]));
    for (const b of drop) synced.delete(b.id);
  }
  state.bots[k] = keep;
}
const newestFirst = (x, y) => String(y.joinAt || y.createdAt).localeCompare(String(x.joinAt || x.createdAt));
// An item only the store still has, back into state.json (so changes to it
// are saved); r: { ws, owner, b } from the store.
function revive(r) {
  const k = personKey(r.ws, r.owner);
  const list = state.bots[k] || (state.bots[k] = []);
  let b = list.find((x) => x.id === r.b.id);
  if (!b) { b = r.b; list.push(b); list.sort(newestFirst); synced.set(b.id, JSON.stringify(b)); }
  return b;
}
const fromStore = (id, ok) => {
  if (!isId(id)) return null;
  const r = store.get(id);
  return r && ok(r) ? revive(r) : null;
};

// --- helpers ---------------------------------------------------------------

const sha256 = (s) => createHash('sha256').update(s).digest('hex');
function sameHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}
const b64u = (buf) => Buffer.from(buf).toString('base64url');

function sign(payload) {
  const body = b64u(JSON.stringify(payload));
  const mac = createHmac('sha256', STATE_SECRET).update(body).digest('base64url');
  return `${body}.${mac}`;
}
function verify(token) {
  const [body, mac] = String(token || '').split('.');
  if (!body || !mac) return null;
  const want = createHmac('sha256', STATE_SECRET).update(body).digest('base64url');
  if (want.length !== mac.length || !timingSafeEqual(Buffer.from(want), Buffer.from(mac))) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return p.exp > Date.now() ? p : null;
  } catch { return null; }
}

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== 'string';
  res.writeHead(status, {
    'Content-Type': isJson ? 'application/json' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body);
}

async function readJson(req, limit = 8192) {
  let size = 0; const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error('too large'), { status: 413 });
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw Object.assign(new Error('bad json'), { status: 400 }); }
}

async function attendee(ws, method, path, body) {
  const r = await fetch(ATTENDEE + path, {
    method,
    headers: { Authorization: `Token ${ws.apiKey}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text.slice(0, 300) }; }
  return { ok: r.ok, status: r.status, data };
}

// Accepted meeting links, and which platform they are.
function platformOf(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { return null; }
  if (u.protocol !== 'https:') return null;
  const h = u.hostname.toLowerCase();
  const is = (d) => h === d || h.endsWith('.' + d);
  if ((is('zoom.us') || is('zoom.com')) && /\/(j|wc\/join|my)\//.test(u.pathname)) return { platform: 'zoom', url: u.href };
  if (h === 'meet.google.com' && /^\/[a-z]{3,4}-[a-z]{4}-[a-z]{3,4}$/.test(u.pathname)) return { platform: 'google_meet', url: u.origin + u.pathname };
  if (is('teams.microsoft.com') || is('teams.live.com')) return { platform: 'teams', url: u.href };
  return null;
}

// Attendee's bot states, in words people understand.
function describe(b) {
  const s = b?.state || 'unknown';
  const words = {
    ready: 'Starting', joining: 'Joining the meeting', joined_not_recording: 'In the meeting, waiting for permission to record',
    joined_recording: 'Recording', joined_recording_paused: 'Recording paused', leaving: 'Leaving', post_processing: 'Saving the recording',
    ended: 'Finished', fatal_error: 'Could not record', waiting_room: 'Waiting to be admitted', joined_recording_permission_denied: 'Recording was not allowed',
    data_deleted: 'Deleted', scheduled: 'Scheduled', staged: 'Starting',
  };
  if (s === 'ended' && b.recording_state !== 'complete' && reason(b)) return 'Could not record';
  return words[s] || s.replace(/_/g, ' ');
}

// Why a bot didn't record, from its events' sub_type (Attendee's
// BotEventSubTypes), in words that say what to do. Zoom's code 63 is
// unpublished_zoom_app.
const OUR_SIDE = 'Something went wrong on our side. Send the notetaker again; if it keeps happening, tell your admin.';
const REASONS = {
  unpublished_zoom_app: 'This meeting is hosted outside your company\'s Zoom account. While the Zoom app is unpublished, host it from your company Zoom account.',
  meeting_not_started_waiting_for_host: 'The meeting never started: it was waiting for its host. Start the meeting (or ask the host to), then send the notetaker again.',
  authorized_user_not_in_meeting_timeout_exceeded: 'You weren\'t in the Zoom meeting. Join it first with the Zoom account you connected, then send the notetaker again.',
  zoom_authorization_failed: 'Zoom refused the notetaker\'s sign-in. Disconnect and connect Zoom again (step 1), then send it again.',
  zoom_app_cannot_join_anonymously: 'Zoom wants a signed-in notetaker for this meeting. Connect your Zoom account (step 1) and join the meeting yourself, then send it again.',
  zoom_meeting_status_failed: 'Zoom wouldn\'t let the notetaker join this meeting. Check the link, or host the meeting from your company Zoom account.',
  zoom_sdk_internal_error: 'Zoom had an internal error. Send the notetaker again.',
  meeting_not_found: 'That meeting wasn\'t found. Check the link; the meeting may have ended.',
  unable_to_connect_to_meeting: 'The notetaker couldn\'t connect to the meeting. Paste the full invite link, including any passcode.',
  request_to_join_denied: 'Someone in the meeting declined to let the notetaker in.',
  waiting_room_timeout_exceeded: 'Nobody admitted the notetaker from the waiting room in time.',
  login_required: 'This meeting only lets signed-in people in. Ask the host to allow guests, or to admit the notetaker.',
  bot_login_attempt_failed: 'This meeting only lets signed-in people in. Ask the host to allow guests, or to admit the notetaker.',
  blocked_by_captcha: 'Google asked the notetaker to prove it isn\'t a robot. Send it again; if it keeps happening, ask the host to admit it.',
  host_denied_permission: 'The host declined Zoom\'s request to record.',
  request_timed_out: 'Nobody answered Zoom\'s request to record in time.',
  host_client_cannot_grant_permission: 'The host\'s Zoom app can\'t allow recording (a browser or phone). The host should use the Zoom desktop app.',
  webinar_attendee_needs_panelist_promotion: 'The notetaker joined the webinar as an attendee. Make it a panelist so it can record.',
  meeting_ended_before_bot_joined: 'The meeting ended before the notetaker got in.',
  leave_requested_before_bot_joined: 'It was stopped before it got into the meeting.',
  bot_not_launched: OUR_SIDE, heartbeat_timeout: OUR_SIDE, process_terminated: OUR_SIDE, attendee_internal_error: OUR_SIDE,
  global_runtime_timeout: OUR_SIDE, ui_element_not_found: OUR_SIDE, out_of_credits: OUR_SIDE, rtmp_connection_failed: OUR_SIDE,
};
const FAIL_EVENTS = new Set(['could_not_join_meeting', 'fatal_error', 'recording_permission_denied']);
function reason(b) {
  const evs = Array.isArray(b?.events) ? b.events : [];
  for (let i = evs.length - 1; i >= 0; i--) {
    const e = evs[i];
    if (FAIL_EVENTS.has(e.type)) return REASONS[e.sub_type] || (e.type === 'fatal_error' ? OUR_SIDE : null);
  }
  return b?.state === 'fatal_error' ? OUR_SIDE : null;
}
const recorded = (d) => d?.state === 'ended' && d?.recording_state === 'complete';
// Every bot: no live transcription, but each speaker's audio is kept (a day)
// for transcription by the local Whisper after the meeting.
// NOTETAKER_RECORDING_VIEW: Attendee's layout. speaker_view_no_sidebar shows
// only the speaker, bigger (Meet's "spotlight").
const VIEW = ['speaker_view', 'speaker_view_no_sidebar', 'gallery_view'].includes(process.env.NOTETAKER_RECORDING_VIEW) ? process.env.NOTETAKER_RECORDING_VIEW : 'speaker_view';
const RECORD_SETTINGS = {
  transcription_settings: { enabled: false },
  recording_settings: { record_async_transcription_audio_chunks: true, view: VIEW },
};
// Running (or about to): the page refreshes while one is, and its recording
// isn't final yet. A scheduled bot (a future booking) waits on its own.
const ACTIVE = new Set(['ready', 'joining', 'joined_not_recording', 'joined_recording', 'joined_recording_paused', 'waiting_room', 'leaving', 'post_processing', 'staged']);
const PENDING = new Set([...ACTIVE, 'scheduled']);

// --- CRM (Twenty) -----------------------------------------------------------
// Through the workspace's own Caddy (https://apps.<domain>/.notetaker/twenty/),
// which checks this workspace's key and adds its Twenty API key; only people
// and companies (read) and notes (create) are allowed there.

const hasCrm = (c) => c.groups.some((g) => g === 'admins' || g === 'app-crm' || g === 'app-crm-admin');

async function crm(ws, method, path, body) {
  const r = await fetch(`${ws.appsUrl}/.notetaker/twenty${path}`, {
    method,
    headers: { 'X-Notetaker-Key': ws.key, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text.slice(0, 300) }; }
  return { ok: r.ok, status: r.status, data };
}
// Twenty answers {data: {people: [...]}} or {data: {createNote: {...}}}.
function records(d) {
  const v = d?.data && Object.values(d.data)[0];
  return Array.isArray(v) ? v : (v?.edges ? v.edges.map((e) => e.node) : []);
}
function created(d) {
  const v = d?.data && Object.values(d.data)[0];
  return v?.id ? v : null;
}
const quote = (q) => `"%${q.replace(/["\\%_]/g, '')}%"`;

async function crmSearch(c, url, res) {
  if (!hasCrm(c)) return send(res, 200, { results: [], noAccess: true });
  const q = (url.searchParams.get('q') || '').trim().slice(0, 60);
  if (q.length < 2) return send(res, 200, { results: [] });
  const v = quote(q);
  const pf = `or(name.firstName[ilike]:${v},name.lastName[ilike]:${v},emails.primaryEmail[ilike]:${v})`;
  const cf = `name[ilike]:${v}`;
  const [p, co] = await Promise.all([
    crm(c.ws, 'GET', `/rest/people?limit=6&depth=1&filter=${encodeURIComponent(pf)}`),
    crm(c.ws, 'GET', `/rest/companies?limit=4&depth=0&filter=${encodeURIComponent(cf)}`),
  ]);
  if (!p.ok && !co.ok) {
    console.error('crm search failed', c.id, p.status, co.status, JSON.stringify(p.data).slice(0, 200));
    return send(res, 502, { error: p.status === 404 || p.status === 403 ? 'The CRM link isn\'t set up for this workspace yet. Ask your admin.' : 'The CRM did not answer. Try again.' });
  }
  const results = [
    ...records(p.data).map((x) => ({
      type: 'person', id: x.id,
      name: [x.name?.firstName, x.name?.lastName].filter(Boolean).join(' ') || x.emails?.primaryEmail || 'Unnamed',
      detail: [x.emails?.primaryEmail, x.company?.name].filter(Boolean).join(' · '),
      companyId: x.companyId || x.company?.id || null,
    })),
    ...records(co.data).map((x) => ({ type: 'company', id: x.id, name: x.name || 'Unnamed company', detail: x.domainName?.primaryLinkUrl || '' })),
  ];
  send(res, 200, { results });
}

// Platform names, and the platforms each workspace records.
const platformName = { zoom: 'Zoom', google_meet: 'Google Meet', teams: 'Teams', phone: 'Phone' };
// The platforms a workspace records (workspaces.json "platforms"; all when unset).
const ALL_PLATFORMS = ['zoom', 'google_meet', 'teams'];
function platformsOf(ws) {
  const p = Array.isArray(ws.platforms) ? ws.platforms.filter((x) => ALL_PLATFORMS.includes(x)) : [];
  return p.length ? p : ALL_PLATFORMS;
}
// The Zoom app a workspace's people connect to: its own (workspaces.json
// "zoomClientId", from NOTETAKER_ZOOM_CLIENT_ID in its .env), else the
// server's (ZOOM_CLIENT_ID). Empty: Zoom isn't set up for that workspace.
function zoomClientIdOf(ws) {
  return typeof ws?.zoomClientId === 'string' ? ws.zoomClientId : ZOOM_CLIENT_ID;
}
// A person's Zoom connection, only if it was made with the workspace's
// current Zoom app (after a switch to another app, people connect again).
// A connection with no clientId counts as the server's app.
function zoomConnection(wsId, ws, email) {
  const conn = state.connections[personKey(wsId, email)];
  return conn && (conn.clientId || ZOOM_CLIENT_ID) === zoomClientIdOf(ws) ? conn : null;
}
const namesOr = (ps) => { const n = ps.map((p) => platformName[p]); return n.length < 2 ? n[0] : `${n.slice(0, -1).join(', ')} or ${n[n.length - 1]}`; };
// --- after the meeting ---------------------------------------------------------
// Every minute, each meeting not yet done moves on a step:
//   1. wait for Attendee to finish (recording saved, or failed)
//   2. transcript: ask Attendee to re-transcribe each speaker's saved audio
//      through the local Whisper (async transcription), then keep the lines here
//   3. summary, action items and chapters from Claude (transcript text only)
//   4. the CRM note (when the meeting has a contact or booking guests)
//   5. the recap email to the person who sent the notetaker
// Meetings without b.v only get step 4. A step that keeps failing is given
// up, and the next one runs.

const fmtTime = (s) => {
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
};
const parseTime = (x) => {
  const p = String(x || '').trim().replace(/^\[|\]$/g, '').split(':').map(Number);
  if (!p.length || p.length > 3 || p.some((n) => !Number.isFinite(n) || n < 0)) return null;
  return p.reduce((a, n) => a * 60 + n, 0);
};
// linkBase: only for a test copy, whose pages aren't on the workspace's apps host.
const meetingLink = (ws, id, t) => `${ws.linkBase || ws.appsUrl}/notetaker-meeting.html?id=${id}${t ? `&t=${Math.floor(t)}` : ''}`;
const whenText = (ws, b) => new Date(b.joinAt || b.createdAt).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short', timeZone: ws.timeZone || 'UTC' });
const meetingTitle = (b) => (isCall(b)
  ? b.title || `${b.call.status}${b.contact?.name ? ` with ${b.contact.name}` : b.call.customer ? ` · ${prettyNumber(b.call.customer)}` : ''}`
  : b.title || b.booking?.title || `${platformName[b.platform] || 'Meeting'} meeting`);

let processing = false;
async function processMeetings() {
  if (processing) return; // one pass at a time
  processing = true;
  try {
    try { ingestCalls(); } catch (e) { console.error('ingest calls', e.message); }
    for (const [k, list] of Object.entries(state.bots)) {
      const [wsId, email] = k.split('|');
      const ws = workspaces[wsId];
      if (!ws) continue;
      for (const b of [...list]) {
        // An entry without v only needs its end filed, and its CRM note if it
        // never got one.
        if (b.done || (!b.v && b.ended && (b.noteId || b.noteGaveUp || !(b.contact || b.guests?.length)))) continue;
        const before = JSON.stringify(b);
        try {
          await advance(wsId, ws, email, b);
        } catch (e) {
          console.error('meeting step failed', wsId, b.id, e.message);
        }
        if (JSON.stringify(b) !== before) save();
      }
    }
  } finally {
    processing = false;
  }
}
setInterval(() => { processMeetings().catch((e) => console.error('processMeetings', e.message)); }, Number(process.env.NOTE_INTERVAL_MS) || 60_000).unref();

async function advance(wsId, ws, email, b) {
  if (isCall(b)) return advanceCall(wsId, ws, email, b);
  if (!b.ended) {
    const r = await attendee(ws, 'GET', `/api/v1/bots/${encodeURIComponent(b.id)}`).catch(() => null);
    if (!r?.ok) {
      // Attendee no longer has it: file it as not recorded, so it leaves "Now".
      if (r?.status === 404) { b.ended = { at: new Date().toISOString(), recorded: false, status: 'Could not record', reason: OUR_SIDE, ...(b.v ? {} : { legacy: true }) }; b.done = true; b.noteGaveUp = true; console.log('meeting gone from Attendee', wsId, b.id); }
      return;
    }
    if (PENDING.has(r.data.state)) return;
    b.ended = { at: new Date().toISOString(), recorded: recorded(r.data), status: describe(r.data), reason: recorded(r.data) ? null : reason(r.data) };
    if (!b.v) b.ended.legacy = true;
    console.log('meeting ended', wsId, b.id, b.ended.recorded ? 'recorded' : `not recorded (${r.data.state})`);
  }
  const ok = b.ended.recorded;
  const age = Date.now() - Date.parse(b.retryAt || b.ended.at);
  // A thumbnail and the length, for the meetings home; never holds up the rest.
  if (b.v && ok && !b.thumb && (b.thumbTries || 0) < 3) await thumbStep(ws, b);

  if (b.v && ok && !b.tx?.final) {
    await transcriptStep(ws, b, age);
    if (!b.tx?.final) return;
  }
  if (b.v && ok && !b.sum?.final) {
    await summaryStep(ws, b);
    if (!b.sum?.final) return;
  }
  if ((b.contact || b.guests?.length) && !b.noteId && !b.noteGaveUp && !b.hidden) {
    await noteStep(wsId, ws, email, b);
    if (!b.noteId && !b.noteGaveUp) return;
  }
  if (b.v && ok && !b.recap?.final) {
    await recapStep(ws, email, b);
    if (!b.recap?.final) return;
  }
  b.done = true;
}

// --- phone calls -----------------------------------------------------------------
// Each pass first picks up the calls the call server finished: a call whose
// details file is at least 10 s old becomes a meeting of its seller, and the
// file is renamed <id>.done.json.
// Then each call moves on a step:
//   1. its contact: the person the seller called from the CRM, else the CRM
//      person with that phone number
//   2. transcript: each side through Whisper, one line per stretch of speech
//   3. summary (as for meetings)
//   4. where the call got to (for the next call to this customer), then the
//      coaching scorecard (answered calls of COACH_MIN_S or more)
//   5. the CRM note, when there is a contact
//   6. for a voicemail or missed call, a CRM task to call back
const COACH_MIN_S = Number(process.env.PHONE_COACH_MIN_S) || 120;
// Call recordings are removed this many days after the call; the transcript,
// summary and scorecard stay.
const KEEP_CALL_DAYS = Math.max(1, Number(process.env.PHONE_KEEP_RECORDINGS_DAYS) || 365);
function expireCalls() {
  const before = new Date(Date.now() - KEEP_CALL_DAYS * 86_400_000).toISOString();
  let n = 0;
  for (const r of store.callsToExpire(before)) {
    for (const part of ['', '-us', '-them', '-vm']) {
      try { unlinkSync(callFile(r.ws, r.b.id, part)); } catch (e) { if (e.code !== 'ENOENT') console.error('call expiry', r.b.id, e.message); }
    }
    const live = (state.bots[personKey(r.ws, r.owner)] || []).find((x) => x.id === r.b.id);
    if (live) live.expired = true;
    else { r.b.expired = true; store.put(r.ws, r.owner, r.b, meetingTitle(r.b)); }
    n++;
  }
  if (n) { save(); console.log('call recordings removed after', KEEP_CALL_DAYS, 'days:', n); }
}
setInterval(() => { try { expireCalls(); } catch (e) { console.error('call expiry', e.message); } }, 6 * 3600_000).unref();
// The seller's share of the talking to aim under, shown on the scorecard.
const TALK_TARGET = Math.min(90, Math.max(10, Number(process.env.PHONE_TALK_TARGET) || 45));
const CALL_TYPES = (() => {
  const set = String(process.env.NOTETAKER_CALL_TYPES || '').split(',').map((t) => t.trim().slice(0, 40)).filter(Boolean);
  const list = set.length ? set : ['Cold call', 'Follow-up', 'Discovery', 'Demo', 'Customer check-in', 'Support', 'Voicemail'];
  return [...new Set([...list.filter((t) => t !== 'Other'), 'Other'])];
})();
const wsOfCall = (id) => String(id).split('_')[1] || '';

function ingestCalls() {
  let dirs;
  try { dirs = readdirSync(CALLS_DIR); } catch { return; }
  let added = 0;
  for (const wsId of dirs) {
    const ws = workspaces[wsId];
    if (!ws || !/^[a-z0-9-]{1,31}$/.test(wsId)) continue;
    let files;
    try { files = readdirSync(`${CALLS_DIR}/${wsId}`); } catch { continue; }
    for (const f of files) {
      const fm = /^(call_[a-z0-9_-]+)\.json$/.exec(f);
      if (!fm || !CALL_ID.test(fm[1])) continue;
      const p = `${CALLS_DIR}/${wsId}/${f}`;
      try { if (Date.now() - statSync(p).mtimeMs < 10_000) continue; } catch { continue; }
      const c = parseCall(readFileSync(p, 'utf8'), wsId);
      if (!c || c.id !== fm[1]) {
        console.error('unreadable call details', wsId, f);
        try { renameSync(p, p.replace(/\.json$/, '.bad.json')); } catch { /* left */ }
        continue;
      }
      const k = personKey(wsId, c.seller);
      const list = state.bots[k] || [];
      if (!list.some((b) => b.id === c.id)) {
        const file = c.voicemail ? callFile(wsId, c.id, '-vm') : callFile(wsId, c.id);
        const recorded = (c.talkS > 0 || c.voicemail) && existsSync(file);
        const status = callStatus(c);
        list.push({
          id: c.id, v: 2, kind: 'call', platform: 'phone', url: '',
          createdAt: c.startedAt || new Date().toISOString(),
          by: state.people[k]?.name || c.seller,
          call: { direction: c.voicemail ? 'voicemail' : c.direction, customer: c.customer, sellerNumber: c.sellerNumber, status, talkS: c.talkS, voicemail: c.voicemail },
          personId: c.personId || null, contact: null,
          durationS: c.talkS,
          ended: { at: c.endedAt || new Date().toISOString(), recorded, status, reason: null },
        });
        list.sort((x, y) => String(y.joinAt || y.createdAt).localeCompare(String(x.joinAt || x.createdAt)));
        keepNewest(k, list);
        added++;
        console.log('call filed', wsId, c.id, status, `${c.talkS} s`);
      }
      try { renameSync(p, callFile(wsId, c.id, '.done', '.json')); } catch (e) { console.error('call details not renamed', c.id, e.message); }
    }
  }
  if (added) save();
}

async function advanceCall(wsId, ws, email, b) {
  const ok = b.ended.recorded;
  if (!b.contactDone) {
    await callContactStep(ws, b);
    if (!b.contactDone) return;
  }
  if (ok && !b.tx?.final) {
    await callTranscriptStep(wsId, b);
    if (!b.tx?.final) return;
  }
  if (ok && !b.sum?.final) {
    await summaryStep(ws, b);
    if (!b.sum?.final) return;
  }
  if (ok && !b.prog?.final) {
    await progressStep(wsId, b, email);
    if (!b.prog?.final) return;
  }
  if (ok && !b.coach?.final) {
    await coachStep(wsId, ws, b, email);
    if (!b.coach?.final) return;
  }
  if (b.contact && !b.noteId && !b.noteGaveUp && !b.hidden) {
    await noteStep(wsId, ws, email, b);
    if (!b.noteId && !b.noteGaveUp) return;
  }
  if ((b.call.voicemail || (b.call.direction === 'in' && !b.call.talkS)) && !b.taskId && !b.taskGaveUp) {
    await callbackStep(wsId, ws, email, b);
    if (!b.taskId && !b.taskGaveUp) return;
  }
  b.done = true;
}

// 1) The contact: the person picked in the CRM (the seller clicked their
// number), else the CRM person whose main phone is this number.
const personContact = (p) => ({
  type: 'person', id: p.id,
  name: [p.name?.firstName, p.name?.lastName].filter(Boolean).join(' ') || p.emails?.primaryEmail || 'Unnamed',
  companyId: p.companyId || p.company?.id || null,
});
async function callContactStep(ws, b) {
  b.contactTries = (b.contactTries || 0) + 1;
  try {
    let p = null;
    if (b.personId) {
      const r = await crm(ws, 'GET', `/rest/people?limit=1&depth=0&filter=${encodeURIComponent(`id[eq]:"${b.personId}"`)}`);
      if (!r.ok) throw new Error(`CRM ${r.status}`);
      p = records(r.data)[0] || null;
    }
    const digits = localDigits(b.call.customer);
    if (!p && digits) {
      const r = await crm(ws, 'GET', `/rest/people?limit=2&depth=0&filter=${encodeURIComponent(`phones.primaryPhoneNumber[like]:"%${digits}%"`)}`);
      if (!r.ok) throw new Error(`CRM ${r.status}`);
      p = records(r.data)[0] || null;
    }
    if (p) b.contact = personContact(p);
    b.contactDone = true;
  } catch (e) {
    console.error('call contact lookup', b.id, e.message);
    if (b.contactTries >= 5) b.contactDone = true;
  }
}

// 2) Transcript: each side separately (so every line knows who said it),
// then both sides' words merged by time.
async function callTranscriptStep(wsId, b) {
  const tx = (b.tx = b.tx || { tries: 0 });
  tx.tries++;
  const seller = b.by || 'Staff';
  const customer = b.contact?.name || prettyNumber(b.call.customer) || 'Customer';
  const parts = b.call.voicemail ? [['-vm', customer]] : [['-us', seller], ['-them', customer]];
  try {
    const sides = [];
    const started = Date.now();
    for (const [part, name] of parts) {
      const f = callFile(wsId, b.id, part);
      if (!existsSync(f)) { sides.push({ name, words: [] }); continue; }
      const audio = await openAsBlob(f, { type: 'audio/wav' });
      const t = await oneAtATime(() => whisper(audio, 'audio.wav', 90 * 60_000));
      sides.push({ name, words: t.utterances[0].words });
    }
    const lines = mergeSides(sides);
    const m = loadMeeting(b.id) || {};
    m.lines = lines;
    m.durationS = b.durationS || (lines.length ? Math.ceil(lines[lines.length - 1].t) : 0);
    if (!b.call.voicemail) m.talk = talkStats(sides, seller);
    saveMeeting(b.id, m);
    tx.final = true;
    tx.at = new Date().toISOString();
    tx.lines = lines.length;
    // The two sides go once the transcript is made; the mix stays.
    if (!b.call.voicemail) for (const part of ['-us', '-them']) { try { unlinkSync(callFile(wsId, b.id, part)); } catch { /* gone */ } }
    console.log('call transcript ready', b.id, lines.length, 'lines', `in ${Math.round((Date.now() - started) / 1000)} s`);
  } catch (e) {
    console.error('call transcript failed', b.id, e.message);
    if (tx.tries >= 5) { tx.final = true; tx.failed = e.message.slice(0, 200); }
  }
}

// 4) Where the call got to, against the Guide's sections: kept on the call
// (b.progress) for the next call to this customer.
const playbookOf = (wsId) => state.phone?.[wsId]?.playbook || DEFAULT_PLAYBOOK;
async function progressStep(wsId, b, email) {
  const pr = (b.prog = b.prog || { tries: 0 });
  const m = loadMeeting(b.id) || {};
  if (!ANTHROPIC_KEY || b.call.voicemail || !m.lines?.length) { pr.final = true; return; }
  const g = guideOf(wsId);
  if (!g && pr.tries < 3 && Date.now() - Date.parse(b.ended.at) < 30 * 60_000) {
    buildGuide(wsId).catch((e) => console.error('call guide', wsId, e.message));
    pr.tries++;
    return;
  }
  const text = m.lines.map((l) => `[${fmtTime(l.t)}] ${l.s}: ${l.text}`).join('\n');
  const earlier = historyText(historyFor(wsId, b, null, email));
  pr.tries++;
  const r = await claudeJson(b.id, progressSystem(g), `${earlier ? `Earlier contact with this customer:\n${earlier}\n\n` : ''}Transcript:\n${text}`, progressSchema(g));
  if (r.retry) { if (pr.tries >= 6) { pr.final = true; pr.failed = r.error; } return; }
  if (r.error) { pr.final = true; pr.failed = r.error; return; }
  b.progress = normalizeProgress(r.out);
  pr.final = true;
  console.log('call progress noted', b.id, b.progress.outcome, r.usage);
}

// Earlier calls and meetings with this call's customer (or with `who`:
// { personId, digits }), before `b` when one is given. Hidden items only
// when they are `viewer`'s own.
function historyFor(wsId, b, who = null, viewer = '') {
  const personId = who ? who.personId : (b.contact?.type === 'person' ? b.contact.id : b.personId) || '';
  const digits = who ? who.digits : localDigits(b?.call?.customer);
  if (!personId && !digits) return callHistory([]);
  try { syncStore(); } catch { /* the store has what it had */ }
  const items = [];
  for (const { b: x } of store.history(wsId, { personId, digits, before: b ? String(b.createdAt) : '', exclude: b?.id || '', viewer })) {
    if (!isCall(x) && !x.ended?.recorded) continue;
    let progress = x.progress || null;
    if (!progress && isCall(x) && !x.call.voicemail && x.sum?.ok) {
      progress = progressFromSummary({ type: x.type, title: x.title, overview: loadMeeting(x.id)?.summary?.overview });
    }
    items.push({
      at: x.createdAt, by: x.by,
      call: isCall(x) ? { talkS: x.call.talkS || 0, status: x.call.status, direction: x.call.direction } : null,
      progress, type: x.type || '', title: x.title || '',
    });
  }
  return callHistory(items);
}

// 5) Coaching scorecard, against the workspace's playbook (Phone settings)
// and what earlier calls with this customer already covered.
async function coachStep(wsId, ws, b, email) {
  const co = (b.coach = b.coach || { tries: 0 });
  const m = loadMeeting(b.id) || {};
  if (!ANTHROPIC_KEY) { co.final = true; co.off = 'no key'; return; }
  if (b.call.voicemail || b.call.talkS < COACH_MIN_S || !m.lines?.length) { co.final = true; co.off = 'short'; return; }
  const text = m.lines.map((l) => `[${fmtTime(l.t)}] ${l.s}: ${l.text}`).join('\n');
  const t = m.talk || {};
  const about = [
    `Phone call, ${b.call.direction === 'in' ? 'the customer called' : 'the salesperson called'}, ${fmtTime(b.call.talkS)} long`,
    `Salesperson: ${b.by || 'Staff'}`,
    `Customer: ${b.contact?.name || 'not in the CRM'}`,
    `Measured: salesperson talked ${t.sellerShare ?? '?'}% of the time; longest stretch without the customer speaking ${t.longestMonologueS ?? '?'} s; ${t.interruptions ?? '?'} times someone started while the other was talking.`,
  ].join('\n');
  co.tries++;
  const r = await claudeJson(b.id, scorecardSystem(playbookOf(wsId), historyText(historyFor(wsId, b, null, email))), `${about}\n\nTranscript:\n${text}`, SCORECARD_SCHEMA);
  if (r.retry) { if (co.tries >= 5) { co.final = true; co.failed = r.error; } return; }
  if (r.error) { co.final = true; co.failed = r.error; return; }
  m.scorecard = { ...normalizeScorecard(r.out, snapper(m.lines)), model: r.model, at: new Date().toISOString() };
  b.score = m.scorecard.overall;
  saveMeeting(b.id, m);
  co.final = true;
  co.ok = true;
  console.log('scorecard ready', b.id, r.model, r.usage);
}

// 6) A task to call back, for the seller, on the contact when there is one;
//    an open one for the same caller and seller gets this call added instead.
const memberIds = new Map(); // `${ws}|${email}` -> workspace member id
async function callbackStep(wsId, ws, email, b) {
  b.taskTries = (b.taskTries || 0) + 1;
  const giveUp = () => { if (b.taskTries >= 10) b.taskGaveUp = true; };
  try {
    const mk = `${wsId}|${email}`;
    if (!memberIds.has(mk)) {
      const r = await crm(ws, 'GET', `/rest/workspaceMembers?limit=1&depth=0&filter=${encodeURIComponent(`userEmail[eq]:"${email.replace(/"/g, '')}"`)}`);
      if (!r.ok) throw new Error(`CRM members ${r.status}`);
      memberIds.set(mk, records(r.data)[0]?.id || null);
    }
    const who = b.contact?.name || prettyNumber(b.call.customer) || 'an unknown number';
    const md = [
      b.call.voicemail ? `${who} left a voicemail${b.call.customer ? ` from ${prettyNumber(b.call.customer)}` : ''}.` : `Missed call from ${who}${b.contact && b.call.customer ? ` (${prettyNumber(b.call.customer)})` : ''}.`,
      '',
      b.ended.recorded ? `[Listen to it](${meetingLink(ws, b.id)}) (sign in to the workspace first).` : '',
      b.call.customer ? `Phone: [${prettyNumber(b.call.customer)}](tel:${b.call.customer})` : '',
    ].filter(Boolean).join('\n');
    const title = `Call back ${who}`;
    const mid = memberIds.get(mk);
    // An open call-back task for the same caller and seller takes this call too.
    if (!b.taskPending) {
      const f = [`title[eq]:"${title.replace(/["\\]/g, '')}"`, 'status[neq]:"DONE"', mid ? `assigneeId[eq]:"${mid}"` : 'assigneeId[is]:NULL'].join(',');
      const open = await crm(ws, 'GET', `/rest/tasks?limit=1&depth=0&filter=${encodeURIComponent(`and(${f})`)}`);
      if (!open.ok) throw new Error(`CRM tasks ${open.status}`);
      const same = records(open.data)[0];
      if (same) {
        const had = same.bodyV2?.markdown || '';
        if (!had.includes(md)) {
          const up = await crm(ws, 'PATCH', `/rest/tasks/${same.id}`, { bodyV2: { markdown: [had, md].filter(Boolean).join('\n\n') }, dueAt: new Date().toISOString() });
          if (!up.ok) throw new Error(`task update ${up.status}`);
        }
        b.taskId = same.id;
        console.log('call-back task updated', wsId, b.id);
        return;
      }
    }
    const rec = { title, status: 'TODO', bodyV2: { markdown: md }, dueAt: new Date().toISOString() };
    if (mid) rec.assigneeId = mid;
    const t = b.taskPending ? { id: b.taskPending } : created((await crm(ws, 'POST', '/rest/tasks', rec)).data);
    if (!t) throw new Error('task not created');
    if (b.contact?.type === 'person') {
      b.taskPending = t.id;
      const nt = await crm(ws, 'POST', '/rest/taskTargets', { taskId: t.id, targetPersonId: b.contact.id });
      if (!nt.ok) throw new Error(`task target ${nt.status}`);
    }
    delete b.taskPending;
    b.taskId = t.id;
    console.log('call-back task', wsId, b.id);
  } catch (e) {
    console.error('call-back task failed', wsId, b.id, e.message);
    giveUp();
  }
}

async function thumbStep(ws, b) {
  b.thumbTries = (b.thumbTries || 0) + 1;
  try {
    const url = await storageUrl(ws, b.id);
    if (!url) throw new Error('no recording URL');
    const r = await fetch(`${FRAMES_URL}/frame`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url }), signal: AbortSignal.timeout(180_000),
    });
    if (!r.ok) throw new Error(`frames ${r.status}`);
    const img = Buffer.from(await r.arrayBuffer());
    if (deletedIds.has(b.id)) return;
    writeFileSync(thumbPath(b.id), img);
    b.thumb = true;
    const d = Math.round(Number(r.headers.get('x-duration')) || 0);
    if (d) b.durationS = d;
  } catch (e) {
    console.error('thumbnail failed', b.id, e.message);
  }
}

// 2) Transcript. Attendee keeps each speaker's audio for a day; the
// transcript endpoint answers 400 until the transcription has finished.
async function transcriptStep(ws, b, age) {
  const tx = (b.tx = b.tx || { tries: 0 });
  const giveUp = (why) => { tx.final = true; tx.failed = why; console.error('transcript given up', b.id, why); };
  if (!tx.id) {
    const r = await attendee(ws, 'POST', `/api/v1/bots/${encodeURIComponent(b.id)}/transcript`, {
      transcription_settings: { custom_async: { token: TRANSCRIBE_TOKEN } },
    }).catch((e) => ({ ok: false, status: 0, data: { error: e.message } }));
    if (r.ok && r.data?.id) { tx.id = r.data.id; tx.at = new Date().toISOString(); console.log('transcribing', b.id, tx.id); return; }
    tx.tries++;
    console.error('transcription request failed', b.id, r.status, JSON.stringify(r.data).slice(0, 200));
    if (r.status === 400 || tx.tries >= 10) giveUp(String(r.data?.error || r.status).slice(0, 200));
    return;
  }
  const rec = await attendee(ws, 'GET', `/api/v1/bots/${encodeURIComponent(b.id)}/recording`).catch(() => null);
  const t = await attendee(ws, 'GET', `/api/v1/bots/${encodeURIComponent(b.id)}/transcript?async_transcription_id=${encodeURIComponent(tx.id)}`).catch(() => null);
  if (!t?.ok || !Array.isArray(t.data)) {
    if (age > TRANSCRIPT_WAIT_MS) giveUp('took too long');
    return;
  }
  const startMs = Number(rec?.data?.start_timestamp_ms) || Math.min(...t.data.map((u) => u.timestamp_ms));
  const lines = buildLines(t.data, startMs);
  const m = loadMeeting(b.id) || {};
  m.lines = lines;
  m.durationS = lines.length ? Math.ceil(lines[lines.length - 1].t) : 0;
  saveMeeting(b.id, m);
  tx.final = true;
  tx.lines = lines.length;
  console.log('transcript ready', b.id, lines.length, 'lines');
}

// Attendee's utterances (one per stretch of one speaker's audio, with
// Whisper's word timings) → transcript lines: { t: seconds into the
// recording, s: speaker, text }, a new line at a sentence end once a line is
// long, or after a long pause.
function buildLines(utts, startMs) {
  const lines = [];
  for (const u of utts) {
    const base = Math.max(0, (Number(u.timestamp_ms) - startMs) / 1000);
    const s = String(u.speaker_name || 'Speaker').slice(0, 80);
    const words = Array.isArray(u.transcription?.words) ? u.transcription.words : [];
    if (!words.length) {
      const text = String(u.transcription?.transcript || '').trim();
      if (text) lines.push({ t: base, s, text });
      continue;
    }
    let cur = null, lastEnd = 0;
    for (const w of words) {
      const word = String(w.word || '');
      if (!word.trim()) continue;
      const at = base + (Number(w.start) || 0);
      if (!cur || (cur.text.length >= 160 && /[.?!]$/.test(cur.text.trimEnd())) || cur.text.length >= 450 || at - lastEnd > 4) {
        cur = { t: Math.round(at * 10) / 10, s, text: '' };
        lines.push(cur);
      }
      // Whisper's words carry their own spacing (" note", "-taker").
      cur.text = cur.text ? cur.text + word : word.trimStart();
      lastEnd = base + (Number(w.end) || Number(w.start) || 0);
    }
  }
  return lines.sort((a, b) => a.t - b.t);
}

// 3) Summary. Only the transcript text (speaker names and words) goes to
// Anthropic; never audio, video or anyone's email address.
// Every point carries the timestamp of the transcript line it comes from,
// so the meeting page, the CRM note and the email can link to that moment.
const AT = { type: 'string', description: 'The [m:ss] or [h:mm:ss] timestamp of the transcript line this comes from, copied exactly, without brackets.' };
// The meeting types a summary picks from: NOTETAKER_MEETING_TYPES (comma
// separated) or the list below, always ending with Other.
const MEETING_TYPES = (() => {
  const set = String(process.env.NOTETAKER_MEETING_TYPES || '').split(',').map((t) => t.trim().slice(0, 40)).filter(Boolean);
  const list = set.length ? set : ['Discovery', 'Sales demo', 'Onboarding', 'Customer check-in', 'Internal'];
  return [...new Set([...list.filter((t) => t !== 'Other'), 'Other'])];
})();
const summarySchema = (types) => ({
  type: 'object',
  additionalProperties: false,
  required: ['title', 'type', 'overview', 'purpose', 'takeaways', 'topics', 'actionItems'],
  properties: {
    title: { type: 'string', description: 'What the meeting was about, in 3 to 8 words. No date or platform.' },
    type: { type: 'string', enum: types, description: 'The kind of meeting.' },
    overview: { type: 'string', description: 'A short summary for someone who missed the meeting: 3 to 5 sentences on who met, what was discussed, what was decided and what happens next.' },
    purpose: {
      type: 'object', additionalProperties: false, required: ['text', 'at'],
      properties: { text: { type: 'string', description: 'Why the meeting was held, in one sentence.' }, at: AT },
    },
    takeaways: {
      type: 'array', description: 'The 3 to 6 most useful outcomes: decisions, numbers, commitments, concerns. Fewer for a short call.',
      items: {
        type: 'object', additionalProperties: false, required: ['label', 'text', 'at'],
        properties: { label: { type: 'string', description: '1 to 3 words naming it.' }, text: { type: 'string', description: 'One sentence.' }, at: AT },
      },
    },
    topics: {
      type: 'array', description: 'The meeting split into topics, in order; roughly one per 3 to 10 minutes. The first starts at the first line.',
      items: {
        type: 'object', additionalProperties: false, required: ['title', 'at', 'points'],
        properties: {
          title: { type: 'string', description: 'The topic in 2 to 6 words.' },
          at: AT,
          points: {
            type: 'array', description: '1 to 5 short points on what was said, each from its own moment.',
            items: { type: 'object', additionalProperties: false, required: ['text', 'at'], properties: { text: { type: 'string' }, at: AT } },
          },
        },
      },
    },
    actionItems: {
      type: 'array', description: 'Every next step someone agreed to or was asked to take. Empty if none.',
      items: {
        type: 'object', additionalProperties: false, required: ['task', 'owner', 'at'],
        properties: {
          task: { type: 'string', description: 'A short imperative, with any due date that was said.' },
          owner: { type: 'string', description: 'Who will do it, by name as in the transcript; "Unassigned" if nobody.' },
          at: AT,
        },
      },
    },
  },
});
const CALL_SYSTEM = `You write the notes for a recorded business phone call between a member of staff and a customer (or a voicemail the customer left), from its transcript, for the staff of the company that recorded it.

The transcript comes from speech recognition, one line per stretch of speech: "[time] Speaker: words". The customer may be named by their phone number. Expect misheard words; read them in context and spell names, companies and products the way they most likely are.

Write in the language of the call. Be concrete and faithful to what was said: names, numbers, dates and decisions. Don't add anything that wasn't said, and don't judge the people.

Every item has "at": the timestamp of the transcript line where it is said (for a topic, where it starts). Copy it exactly from that line, so a reader who clicks it lands on that moment.

If the transcript has little or no real content (a wrong number, silence, an answering machine), say so in the purpose and leave the lists empty.

${NAMES_RULE}`;
const SUMMARY_SYSTEM =`You write the notes for a recorded business meeting (a Zoom, Google Meet or Teams call), from its transcript, for the staff of the company that recorded it.

The transcript comes from speech recognition, one line per stretch of speech: "[time] Speaker name: words". Speaker names are display names from the meeting. Expect misheard words; read them in context and spell names, companies and products the way they most likely are.

Write in the language the meeting was held in. Be concrete and faithful to what was said: names, numbers, dates and decisions. Don't add anything that wasn't said, and don't judge the people.

Every item has "at": the timestamp of the transcript line where it is said (for a topic, where it starts). Copy it exactly from that line, so a reader who clicks it lands on that moment.

If the transcript has little or no real content (a test, silence, people waiting), say so in the purpose and leave the lists empty.

${NAMES_RULE}`;

// Claude's answer → what is kept: times as seconds, snapped to the start of
// the transcript line at or before them, and nothing past the end.
function snapper(lines) {
  const starts = lines.map((l) => l.t);
  const last = starts[starts.length - 1] || 0;
  return (x) => {
    const t = parseTime(x);
    if (t === null || t > last + 1) return null;
    let s = starts[0] || 0;
    for (const v of starts) { if (v <= t + 0.5) s = v; else break; }
    return s;
  };
}
function normalizeSummary(out, lines, types = MEETING_TYPES) {
  const str = (x, n) => String(x ?? '').trim().slice(0, n);
  const at = snapper(lines);
  const topics = (out.topics || []).map((tp) => ({
    title: str(tp.title, 120), t: at(tp.at),
    points: (tp.points || []).map((p) => ({ text: str(p.text, 500), t: at(p.at) })).filter((p) => p.text).slice(0, 8),
  })).filter((tp) => tp.title && tp.t !== null).sort((a, b) => a.t - b.t).slice(0, 40);
  return {
    title: str(out.title, 120),
    type: types.includes(out.type) && out.type !== 'Other' ? out.type : '',
    overview: str(out.overview, 2500),
    purpose: { text: str(out.purpose?.text, 600), t: at(out.purpose?.at) },
    takeaways: (out.takeaways || []).map((k) => ({ label: str(k.label, 60), text: str(k.text, 600), t: at(k.at) })).filter((k) => k.text).slice(0, 10),
    topics,
    actionItems: (out.actionItems || []).map((a) => ({ task: str(a.task, 400), owner: str(a.owner, 80) || 'Unassigned', t: at(a.at) })).filter((a) => a.task).slice(0, 30),
  };
}

async function summaryStep(ws, b) {
  const sum = (b.sum = b.sum || { tries: 0 });
  const m = loadMeeting(b.id) || {};
  if (!ANTHROPIC_KEY || !m.lines?.length) { sum.final = true; sum.off = !ANTHROPIC_KEY ? 'no key' : 'no transcript'; return; }
  const text = m.lines.map((l) => `[${fmtTime(l.t)}] ${l.s}: ${l.text}`).join('\n');
  if (text.length > 2_500_000) { sum.final = true; sum.failed = 'transcript too long'; return; }
  const call = isCall(b);
  const about = (call ? [
    `Phone call: ${b.call.voicemail ? 'a voicemail the customer left' : b.call.direction === 'in' ? 'the customer called' : 'the staff member called'}`,
    `Date: ${whenText(ws, b)}`,
    `Staff member: ${b.by || 'a staff member'}`,
    `Customer: ${b.contact?.name ? `${b.contact.name} (CRM contact)` : 'not in the CRM'}`,
  ] : [
    `Platform: ${platformName[b.platform] || 'meeting'}`,
    b.booking?.title ? `Booking: ${b.booking.title}` : '',
    `Date: ${whenText(ws, b)}`,
    `Recorded for: ${b.by || 'a staff member'}`,
    b.contact?.name ? `With (CRM contact): ${b.contact.name}` : '',
  ]).filter(Boolean).join('\n');
  const types = call ? CALL_TYPES : MEETING_TYPES;
  sum.tries++;
  const r = await claudeJson(b.id, call ? CALL_SYSTEM : SUMMARY_SYSTEM, `${about}\n\nTranscript:\n${text}`, summarySchema(types));
  if (r.retry) { if (sum.tries >= 5) { sum.final = true; sum.failed = r.error; } return; }
  if (r.error) { sum.final = true; sum.failed = r.error; return; }
  m.summary = { ...normalizeSummary(r.out, m.lines, types), model: r.model, at: new Date().toISOString() };
  saveMeeting(b.id, m);
  if (m.summary.title) b.title = m.summary.title;
  if (m.summary.type) b.type = m.summary.type;
  sum.final = true;
  sum.ok = true;
  console.log('summary ready', b.id, r.model, r.usage);
}

// One structured answer from Claude: { out, model, usage } when it worked,
// { retry, error } when it's worth asking again, { error } when not.
async function claudeJson(id, system, content, schema) {
  let r, data;
  try {
    r = await fetch(`${ANTHROPIC_URL}/v1/messages`, {
      method: 'POST',
      headers: {
        'x-api-key': ANTHROPIC_KEY,
        'anthropic-version': '2026-10-21',
        // On a policy decline, Anthropic re-runs the request on its
        // recommended fallback model instead of returning a refusal.
        'anthropic-beta': 'server-side-fallback-2026-07-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: SUMMARY_MODEL,
        max_tokens: 16000,
        // Processed in the US only; the default ("global") may run anywhere.
        inference_geo: 'us',
        fallbacks: 'default',
        output_config: { effort: 'high', format: { type: 'json_schema', schema } },
        system,
        messages: [{ role: 'user', content }],
      }),
      signal: AbortSignal.timeout(10 * 60_000),
    });
    data = await r.json().catch(() => null);
  } catch (e) {
    console.error('Claude request failed', id, e.message);
    return { retry: true, error: 'Anthropic unreachable' };
  }
  if (!r.ok) {
    console.error('Claude refused', id, r.status, JSON.stringify(data?.error || data).slice(0, 300));
    return { retry: r.status === 429 || r.status >= 500, error: `Anthropic answered ${r.status}` };
  }
  if (data.stop_reason !== 'end_turn') {
    console.error('Claude stopped', id, data.stop_reason, JSON.stringify(data.stop_details || '').slice(0, 200));
    return { retry: true, error: `stopped: ${data.stop_reason}` };
  }
  try {
    const out = JSON.parse(data.content.filter((c) => c.type === 'text').map((c) => c.text).join(''));
    return { out, model: data.model, usage: `${data.usage?.input_tokens || 0} in / ${data.usage?.output_tokens || 0} out` };
  } catch (e) {
    console.error('Claude answer not JSON', id, e.message);
    return { retry: true, error: 'unreadable answer' };
  }
}

// 4) The CRM note. A booking is filed on its guest, and only with a
// recording.
async function noteStep(wsId, ws, email, b) {
  const ok = b.ended.recorded;
  if (!b.contact) {
    if (!ok) { b.noteGaveUp = true; return; }
    b.contact = await guestContact(ws, b.guests).catch((e) => { console.error('guest lookup', wsId, b.id, e.message); return null; });
    if (!b.contact) {
      b.noteTries = (b.noteTries || 0) + 1;
      if (b.noteTries >= 10) b.noteGaveUp = true;
      return;
    }
  }
  const m = (b.v && loadMeeting(b.id)) || {};
  const sm = m.summary;
  const call = isCall(b);
  const plat = call ? 'Phone call' : platformName[b.platform] || 'Meeting';
  const title = call
    ? `${sm?.title ? `${b.call.status}: ${sm.title}` : `${b.call.status} · ${prettyNumber(b.call.customer)}`} · ${whenText(ws, b)}`
    : `${sm?.title || b.booking?.title || `${plat} recording`} · ${whenText(ws, b)}`;
  const callLine = () => {
    const num = prettyNumber(b.call.customer), mine = prettyNumber(b.call.sellerNumber);
    if (b.call.voicemail) return `**Voicemail** from ${b.contact.name}${num ? ` (${num})` : ''} for ${b.by || email}${mine ? ` on ${mine}` : ''}.`;
    if (b.call.direction === 'in') return `**${b.call.status}** from ${b.contact.name}${num ? ` (${num})` : ''} to ${b.by || email}${mine ? ` on ${mine}` : ''}${b.call.talkS ? `, ${fmtTime(b.call.talkS)}` : ''}.`;
    return `**${b.call.status}**: ${b.by || email} called ${b.contact.name}${num ? ` at ${num}` : ''}${mine ? ` from ${mine}` : ''}${b.call.talkS ? `, ${fmtTime(b.call.talkS)}` : ''}.`;
  };
  const lines = [
    call ? callLine()
      : b.booking
        ? `**${plat}** booking "${b.booking.title || 'Meeting'}" with ${b.contact.name}, hosted by ${b.by || email}.`
        : `**${plat}** with ${b.contact.name}, sent by ${b.by || email}.`,
    '',
  ];
  if (!ok && call) { /* the first line says what happened */ }
  else if (!ok) lines.push(`No recording: ${(b.ended.reason || b.ended.status || 'not recorded').replace(/\.$/, '')}.`, '');
  else if (call) lines.push(`[Open the call](${meetingLink(ws, b.id)}): recording, transcript and summary. Sign in to the workspace first.`, '');
  else if (b.v) lines.push(`[Open the meeting](${meetingLink(ws, b.id)}): recording, transcript and summary. [Download the recording](${ws.linkBase || ws.appsUrl}/notetaker/bots/${b.id}/recording). Sign in to the workspace first.`, '');
  else lines.push(`[Download the recording](${ws.appsUrl}/notetaker/bots/${b.id}/recording) (sign in to the workspace first).`, '');
  if (sm) {
    const ln = (t) => (t === null || t === undefined ? '' : ` [${fmtTime(t)}](${meetingLink(ws, b.id, t)})`);
    if (sm.type) lines.push(`Type: ${sm.type}`, '');
    if (sm.overview) lines.push('## Summary', '', sm.overview, '');
    if (sm.purpose?.text) lines.push('## Meeting purpose', '', sm.purpose.text + ln(sm.purpose.t), '');
    if (sm.takeaways.length) lines.push('## Key takeaways', '', ...sm.takeaways.map((k) => `- **${k.label}:** ${k.text}${ln(k.t)}`), '');
    if (sm.actionItems.length) lines.push('## Action items', '', ...sm.actionItems.map((a) => `- [ ] ${a.task} (${a.owner})${ln(a.t)}`), '');
    if (sm.topics.length) {
      lines.push('## Topics', '');
      for (const tp of sm.topics) lines.push(`- **${tp.title}**${ln(tp.t)}`, ...tp.points.map((p) => `  - ${p.text}${ln(p.t)}`));
      lines.push('');
    }
  } else if (ok && b.v && m.lines?.length) {
    lines.push(`A transcript is on the ${call ? 'call' : 'meeting'} page; no summary was made.`, '');
  }
  if (!call) lines.push(`Meeting: ${b.url.split('?')[0]}`);
  // A note made on an earlier pass whose contact link failed: link it again
  // rather than making another one.
  const n = b.notePending ? { ok: true, data: null } : await crm(ws, 'POST', '/rest/notes', { title, bodyV2: { markdown: lines.join('\n') } }).catch((e) => ({ ok: false, status: 0, data: { error: e.message } }));
  const note = b.notePending ? { id: b.notePending } : n.ok && created(n.data);
  if (!note) {
    b.noteTries = (b.noteTries || 0) + 1;
    if (b.noteTries >= 10) b.noteGaveUp = true;
    console.error('note failed', wsId, b.id, n.status, JSON.stringify(n.data).slice(0, 200));
    return;
  }
  // A note's links are targetPersonId / targetCompanyId. If that link fails,
  // the next pass links the same note again.
  const targets = [b.contact.type === 'company' ? { targetCompanyId: b.contact.id } : { targetPersonId: b.contact.id }];
  if (b.contact.type === 'person' && b.contact.companyId) targets.push({ targetCompanyId: b.contact.companyId });
  for (const [i, t] of targets.entries()) {
    const nt = await crm(ws, 'POST', '/rest/noteTargets', { noteId: note.id, ...t }).catch((e) => ({ ok: false, status: 0, data: { error: e.message } }));
    if (nt.ok) continue;
    console.error('note target failed', wsId, b.id, nt.status, JSON.stringify(nt.data).slice(0, 200));
    if (i > 0) continue; // the company link is optional
    b.notePending = note.id;
    b.noteTries = (b.noteTries || 0) + 1;
    if (b.noteTries >= 10) { b.noteGaveUp = true; b.noteId = note.id; }
    return;
  }
  delete b.notePending;
  b.noteId = note.id;
  console.log('filed note', wsId, b.id, b.contact.type);
}

// 5) The recap to the person who sent the notetaker (the host, for a
// booking). They send it on to the participants from the meeting page.
async function recapStep(ws, email, b) {
  const rc = (b.recap = b.recap || { tries: 0 });
  if (!ws.smtp?.password) { rc.final = true; rc.off = 'no mail settings'; return; }
  const m = loadMeeting(b.id) || {};
  const mail = recapMail(ws, b, m, { forOwner: true });
  rc.tries++;
  try {
    await smtpSend(ws.smtp, { fromName: ws.botName || 'Notetaker', to: email, subject: mail.subject, text: mail.text, html: mail.html });
    rc.final = true; rc.sentAt = new Date().toISOString();
    console.log('recap sent', b.id);
  } catch (e) {
    console.error('recap failed', b.id, e.message);
    if (rc.tries >= 5) { rc.final = true; rc.failed = e.message.slice(0, 200); }
  }
}

// --- mail ----------------------------------------------------------------------
// Each workspace's own SES sender: its SMTP_FROM (by default
// no-reply@<MAIL_SUBDOMAIN>.<domain>), with the login
// notetaker-sync.sh copies from the workspace's .env.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// The recap: for the owner, with links to the meeting page (which needs a
// workspace sign-in); for participants, plain text they can edit first.
function recapMail(ws, b, m, { forOwner }) {
  const sm = m.summary;
  const plat = platformName[b.platform] || 'Meeting';
  const title = meetingTitle(b);
  const when = whenText(ws, b);
  const subject = `Meeting recap: ${title}`;
  if (!forOwner) {
    // For participants: plain text they can edit. The meeting page needs a
    // workspace sign-in, so the only link is the share link.
    // The recording's link isn't in the draft: it's added when it's sent,
    // if the owner ticks "Include a link to the recording" (withShareLink).
    const t = [`Hi,`, '', `Thanks for joining "${title}" on ${when}${when.endsWith('.') ? '' : '.'} Here is a short recap.`, ''];
    if (sm?.overview) t.push(sm.overview, '');
    else if (sm?.purpose?.text) t.push(sm.purpose.text, '');
    if (sm?.takeaways?.length) t.push('Key takeaways', ...sm.takeaways.map((k) => `- ${k.label ? `${k.label}: ` : ''}${k.text}`), '');
    if (sm?.actionItems?.length) t.push('Next steps', ...sm.actionItems.map((a) => `- ${a.task} (${a.owner})`), '');
    if (sm?.topics?.length) t.push('Topics', ...sm.topics.map((tp) => `- ${tp.title}`), '');
    t.push('Best regards,', b.by || '');
    return { subject, text: t.join('\n').trim() + '\n' };
  }
  const open = meetingLink(ws, b.id);
  const lines = m.lines?.length || 0;
  const H2 = (x) => `<h2 style="font-size:16px;margin:18px 0 4px">${esc(x)}</h2>`;
  const tl = (t) => (t === null || t === undefined ? '' : ` <a href="${esc(meetingLink(ws, b.id, t))}" style="color:#b45309;font-size:13px;font-weight:600;text-decoration:none;font-variant-numeric:tabular-nums">${fmtTime(t)}</a>`);
  const tt = (t) => (t === null || t === undefined ? '' : ` (${fmtTime(t)}: ${meetingLink(ws, b.id, t)})`);
  const text = [
    `${title}`, `${plat} · ${when}${b.contact?.name ? ` · with ${b.contact.name}` : ''}${sm?.type ? ` · ${sm.type}` : ''}`, '',
    `Open the meeting (recording, transcript, summary): ${open}`, '',
  ];
  let html = `<div style="font:15px/1.5 -apple-system,'Segoe UI',Roboto,Arial,sans-serif;color:#111827;max-width:640px">
<h1 style="font-size:20px;margin:0 0 4px">${esc(title)}</h1>
<p style="margin:0 0 16px;color:#4b5563">${esc(plat)} · ${esc(when)}${b.contact?.name ? ` · with ${esc(b.contact.name)}` : ''}${sm?.type ? ` · ${esc(sm.type)}` : ''}</p>
<p style="margin:0 0 8px"><a href="${esc(open)}" style="background:#b45309;color:#fff;padding:8px 14px;border-radius:8px;text-decoration:none;font-weight:600">Open the meeting</a></p>
<p style="margin:0 0 4px;color:#6b7280;font-size:13px">Each time below opens the recording at that moment.</p>`;
  if (sm?.overview) { text.push('SUMMARY', sm.overview, ''); html += H2('Summary') + `<p style="margin:0">${esc(sm.overview)}</p>`; }
  if (sm?.purpose?.text) { text.push('PURPOSE', sm.purpose.text + tt(sm.purpose.t), ''); html += H2('Meeting purpose') + `<p style="margin:0">${esc(sm.purpose.text)}${tl(sm.purpose.t)}</p>`; }
  if (sm?.takeaways?.length) {
    text.push('KEY TAKEAWAYS', ...sm.takeaways.map((k) => `- ${k.label ? `${k.label}: ` : ''}${k.text}${tt(k.t)}`), '');
    html += H2('Key takeaways') + `<ul style="margin:0;padding-left:20px">${sm.takeaways.map((k) => `<li style="margin:3px 0">${k.label ? `<b>${esc(k.label)}:</b> ` : ''}${esc(k.text)}${tl(k.t)}</li>`).join('')}</ul>`;
  }
  if (sm?.actionItems?.length) {
    text.push('ACTION ITEMS', ...sm.actionItems.map((a) => `- ${a.task} (${a.owner})${tt(a.t)}`), '');
    html += H2('Action items') + `<ul style="margin:0;padding-left:20px">${sm.actionItems.map((a) => `<li style="margin:3px 0">${esc(a.task)} <b>(${esc(a.owner)})</b>${tl(a.t)}</li>`).join('')}</ul>`;
  }
  if (sm?.topics?.length) {
    text.push('TOPICS');
    html += H2('Topics');
    for (const tp of sm.topics) {
      text.push(`- ${tp.title}${tt(tp.t)}`, ...tp.points.map((p) => `    - ${p.text}`));
      html += `<p style="margin:10px 0 2px"><b>${esc(tp.title)}</b>${tl(tp.t)}</p>${tp.points.length ? `<ul style="margin:0;padding-left:20px">${tp.points.map((p) => `<li style="margin:2px 0;color:#374151">${esc(p.text)}${tl(p.t)}</li>`).join('')}</ul>` : ''}`;
    }
    text.push('');
  }
  if (!sm) {
    const why = lines ? 'The transcript is on the meeting page; no summary was made.' : 'No transcript was made for this meeting; the recording is on the meeting page.';
    text.push(why, '');
    html += `<p>${esc(why)}</p>`;
  }
  const foot = 'To send a recap to the participants, open the meeting and click "Send to participants": you review it first. This email went only to you.';
  text.push(foot);
  html += `<p style="margin:24px 0 0;color:#6b7280;font-size:13px">${esc(foot)}</p></div>`;
  return { subject, text: text.join('\n') + '\n', html };
}

// The recap's text with the recording's share link after its opening
// paragraph (after "Hi," and the one under it), or at the top.
function withShareLink(ws, text, url, sh) {
  const until = new Date(sh.exp).toLocaleDateString('en', { dateStyle: 'medium', timeZone: ws.timeZone || 'UTC' });
  const block = [`Watch the recording, with the transcript (until ${until}):`, url, ...(sh.verify ? ['To open it, type this email address; you\'ll get a code by email.'] : [])].join('\n');
  const parts = text.split(/\n{2,}/);
  const at = parts.length > 2 && parts[0].length <= 40 && !parts[0].includes('\n') ? 2 : parts.length > 1 ? 1 : 0;
  parts.splice(at, 0, block);
  return parts.join('\n\n');
}

// Plain text someone edited → simple HTML: paragraphs, and "- " lines as a list.
function textToHtml(t) {
  const blocks = String(t).replace(/\r/g, '').trim().split(/\n{2,}/);
  return `<div style="font:15px/1.5 -apple-system,'Segoe UI',Roboto,Arial,sans-serif;color:#111827;max-width:640px">${blocks.map((bl) => {
    const ls = bl.split('\n');
    const items = ls.filter((l) => /^\s*[-•]\s+/.test(l));
    if (items.length && items.length >= ls.length - 1) {
      const head = ls.length > items.length ? `<p style="margin:12px 0 4px;font-weight:600">${esc(ls[0])}</p>` : '';
      return `${head}<ul style="margin:0 0 8px;padding-left:20px">${items.map((l) => `<li>${esc(l.replace(/^\s*[-•]\s+/, ''))}</li>`).join('')}</ul>`;
    }
    return `<p style="margin:0 0 12px">${ls.map(esc).join('<br>')}</p>`;
  }).join('')}</div>`;
}

const mimeWord = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`);
const b64lines = (s) => Buffer.from(s, 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n');
const EMAIL = /^[^\s@<>(),;:"\\]+@[^\s@<>(),;:"\\]+\.[^\s@<>(),;:"\\]+$/;

// A minimal SMTP client (STARTTLS on 587, TLS on 465, AUTH LOGIN): enough for
// SES, with no npm dependency. One message, one recipient.
async function smtpSend(cfg, { fromName, to, replyTo, subject, text, html }) {
  if (!EMAIL.test(to) || !EMAIL.test(cfg.from)) throw new Error('bad address');
  const port = Number(cfg.port) || 587;
  const boundary = `nt-${randomBytes(12).toString('hex')}`;
  const msg = [
    `From: ${mimeWord(fromName.replace(/["\r\n<>]/g, ''))} <${cfg.from}>`,
    `To: <${to}>`,
    ...(replyTo && EMAIL.test(replyTo) ? [`Reply-To: <${replyTo}>`] : []),
    `Subject: ${mimeWord(subject.replace(/[\r\n]+/g, ' '))}`,
    `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${randomBytes(16).toString('hex')}@${cfg.from.split('@')[1]}>`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`, 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', b64lines(text),
    `--${boundary}`, 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: base64', '', b64lines(html || textToHtml(text)),
    `--${boundary}--`, '',
  ].join('\r\n');

  let sock = port === 465 ? tlsConnect({ host: cfg.host, port, servername: cfg.host }) : netConnect({ host: cfg.host, port });
  sock.setTimeout(30_000);
  let buf = '';
  let waiting = null;
  const onData = (d) => { buf += d.toString('utf8'); pump(); };
  const pump = () => {
    if (!waiting) return;
    const m = buf.match(/^(?:\d{3}-[^\r\n]*\r\n)*(\d{3})(?: [^\r\n]*)?\r\n/);
    if (!m) return;
    buf = buf.slice(m[0].length);
    const w = waiting; waiting = null; w.resolve({ code: Number(m[1]), text: m[0].trim() });
  };
  const fail = (e) => { if (waiting) { const w = waiting; waiting = null; w.reject(e); } };
  const attach = (s) => {
    s.on('data', onData);
    s.on('error', fail);
    s.on('timeout', () => { fail(new Error('SMTP timeout')); s.destroy(); });
    s.on('close', () => fail(new Error('SMTP connection closed')));
  };
  attach(sock);
  const reply = () => new Promise((resolve, reject) => { waiting = { resolve, reject }; pump(); });
  const cmd = async (line, want, shown = line) => {
    if (line !== null) sock.write(line + '\r\n');
    const r = await reply();
    if (!want.includes(r.code)) throw new Error(`SMTP ${shown.split(' ')[0] || 'greeting'}: ${r.text.slice(0, 200)}`);
    return r;
  };
  try {
    if (port !== 465) await new Promise((res, rej) => { sock.once('connect', res); sock.once('error', rej); });
    await cmd(null, [220], '');
    await cmd('EHLO notetaker', [250]);
    if (port !== 465) {
      await cmd('STARTTLS', [220]);
      sock.removeAllListeners('data'); sock.removeAllListeners('error'); sock.removeAllListeners('timeout'); sock.removeAllListeners('close');
      sock = tlsConnect({ socket: sock, servername: cfg.host });
      sock.setTimeout(30_000);
      attach(sock);
      await new Promise((res, rej) => { sock.once('secureConnect', res); sock.once('error', rej); });
      await cmd('EHLO notetaker', [250]);
    }
    await cmd('AUTH LOGIN', [334]);
    await cmd(Buffer.from(cfg.user).toString('base64'), [334], 'AUTH user');
    await cmd(Buffer.from(cfg.password).toString('base64'), [235], 'AUTH password');
    await cmd(`MAIL FROM:<${cfg.from}>`, [250]);
    await cmd(`RCPT TO:<${to}>`, [250, 251]);
    await cmd('DATA', [354]);
    await cmd(msg.replace(/^\./gm, '..') + '\r\n.', [250], 'DATA body');
    sock.write('QUIT\r\n');
  } finally {
    setTimeout(() => sock.destroy(), 1000).unref();
  }
}

// A booking's guest in the CRM: the first guest whose email is a person
// there, else the first guest, added as a new person.
async function guestContact(ws, guests) {
  for (const g of guests) {
    const f = `emails.primaryEmail[eq]:"${g.email.replace(/["\\]/g, '')}"`;
    const r = await crm(ws, 'GET', `/rest/people?limit=1&depth=1&filter=${encodeURIComponent(f)}`);
    if (!r.ok) throw new Error(`search ${r.status}`);
    const x = records(r.data)[0];
    if (x) {
      return { type: 'person', id: x.id, companyId: x.companyId || x.company?.id || null,
        name: [x.name?.firstName, x.name?.lastName].filter(Boolean).join(' ') || g.name || g.email };
    }
  }
  const g = guests[0];
  const parts = (g.name || '').trim().split(/\s+/).filter(Boolean);
  const name = { firstName: parts[0] || g.email.split('@')[0], lastName: parts.slice(1).join(' ') };
  const r = await crm(ws, 'POST', '/rest/people', { name, emails: { primaryEmail: g.email } });
  const p = r.ok && created(r.data);
  if (!p) throw new Error(`create person ${r.status} ${JSON.stringify(r.data).slice(0, 200)}`);
  console.log('added guest to the CRM', p.id);
  return { type: 'person', id: p.id, companyId: null, name: [name.firstName, name.lastName].filter(Boolean).join(' ') };
}

// --- Cal.com bookings (Booking) ----------------------------------------------

const FREE_MAIL = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'yahoo.com', 'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com']);
const domainOf = (e) => e.split('@')[1] || '';
const MAX_NOTICES = 5;

function notice(k, text) {
  const p = (state.people[k] = state.people[k] || {});
  p.notices = [{ at: new Date().toISOString(), text }, ...(p.notices || [])].slice(0, MAX_NOTICES);
}

function findBooking(wsId, uid) {
  for (const [k, list] of Object.entries(state.bots)) {
    if (!k.startsWith(wsId + '|')) continue;
    const i = list.findIndex((b) => b.booking?.uid === uid);
    if (i >= 0) return { k, list, i, b: list[i] };
  }
  return null;
}

// A cancelled (or moved) booking: remove its bot if it hasn't started.
async function dropBooking(wsId, ws, uid) {
  const f = uid && findBooking(wsId, uid);
  if (!f) return;
  const r = await attendee(ws, 'GET', `/api/v1/bots/${encodeURIComponent(f.b.id)}`).catch(() => null);
  if (r?.ok && r.data.state !== 'scheduled') return; // already joined: keep it
  if (r?.ok) {
    const d = await attendee(ws, 'DELETE', `/api/v1/bots/${encodeURIComponent(f.b.id)}`).catch(() => null);
    if (!d?.ok && d?.status !== 404) console.error('unschedule failed', wsId, f.b.id, d?.status);
  }
  f.list.splice(f.i, 1);
  console.log('booking bot removed', wsId, f.b.id);
}

async function scheduleBooking(wsId, ws, p, { reassigned = false } = {}) {
  const uid = String(p.uid || '');
  const host = String(p.organizer?.email || '').trim().toLowerCase();
  if (!uid || !host) return 'no uid or host';
  const k = personKey(wsId, host);
  const person = state.people[k];
  if (!person?.access) return 'host has no notetaker';
  if (person.auto === false) return 'host turned automatic joining off';
  if (findBooking(wsId, uid)) return 'already scheduled';
  const title = String(p.title || p.type || 'Meeting').slice(0, 120);
  const start = new Date(p.startTime), end = new Date(p.endTime || p.startTime);
  if (Number.isNaN(start.getTime())) return 'no start time';
  if (end.getTime() < Date.now()) return 'already over';

  const links = [p.metadata?.videoCallUrl, p.videoCallData?.url, p.location].filter((x) => typeof x === 'string');
  const m = links.map(platformOf).find(Boolean);
  if (!m) {
    notice(k, `"${title}" wasn't recorded: its location isn't a Google Meet or Zoom link. Set the location on your event type in Booking.`);
    return 'no meeting link';
  }
  if (!platformsOf(ws).includes(m.platform)) {
    notice(k, `"${title}" wasn't recorded: this workspace doesn't record ${platformName[m.platform]} meetings.`);
    return 'platform off';
  }
  const conn = zoomConnection(wsId, ws, host);
  if (m.platform === 'zoom' && !conn) {
    notice(k, `"${title}" wasn't recorded: it's on Zoom and your Zoom account isn't connected. Connect it in step 1.`);
    return 'zoom not connected';
  }
  // The client(s): guests other than the host and the host's own colleagues.
  const hostDomain = domainOf(host);
  const guests = (Array.isArray(p.attendees) ? p.attendees : [])
    .map((a) => ({ email: String(a?.email || '').trim().toLowerCase(), name: String(a?.name || '').slice(0, 120) }))
    .filter((a) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a.email) && a.email !== host)
    .filter((a) => FREE_MAIL.has(hostDomain) || domainOf(a.email) !== hostDomain)
    .slice(0, 5);

  const payload = {
    meeting_url: m.url,
    bot_name: ws.botName || 'Notetaker',
    ...RECORD_SETTINGS,
    metadata: { workspace: wsId, email: host, booking: uid },
    deduplication_key: reassigned ? `calcom-${uid}-${host}` : `calcom-${uid}`,
  };
  // Join a minute before the start; right away if that's already past.
  const joinAt = new Date(start.getTime() - 60_000);
  if (joinAt.getTime() > Date.now() + 30_000) payload.join_at = joinAt.toISOString();
  if (m.platform === 'zoom') payload.zoom_settings = { onbehalf_token: { zoom_oauth_connection_user_id: conn.zoomUserId } };
  const r = await attendee(ws, 'POST', '/api/v1/bots', payload);
  if (!r.ok) {
    console.error('booking bot failed', wsId, r.status, JSON.stringify(r.data).slice(0, 300));
    notice(k, `"${title}" couldn't be scheduled for recording. Send the notetaker by hand when the meeting starts.`);
    return 'attendee refused';
  }
  const mine = state.bots[k] || [];
  mine.unshift({ id: r.data.id, v: 2, platform: m.platform, url: m.url, createdAt: new Date().toISOString(), joinAt: start.toISOString(),
    contact: null, guests, booking: { uid, title }, by: String(p.organizer?.name || host).slice(0, 120) });
  keepNewest(k, mine);
  console.log('booking bot scheduled', wsId, r.data.id, m.platform, start.toISOString());
  return 'scheduled';
}

async function calcomHook(wsId, req, res) {
  const ws = workspaces[wsId];
  if (!ws?.calcomSecret) return send(res, 404, 'Not found');
  let size = 0; const chunks = [];
  for await (const ch of req) {
    size += ch.length;
    if (size > 512 * 1024) return send(res, 413, 'Too large');
    chunks.push(ch);
  }
  const raw = Buffer.concat(chunks);
  const want = createHmac('sha256', ws.calcomSecret).update(raw).digest('hex');
  if (!sameHex(want, String(req.headers['x-cal-signature-256'] || ''))) return send(res, 401, 'Bad signature');
  let body;
  try { body = JSON.parse(raw.toString('utf8')); } catch { return send(res, 400, 'Bad JSON'); }
  const ev = body.triggerEvent, p = body.payload || {};
  let result = 'ignored';
  if (ev === 'BOOKING_CANCELLED') { await dropBooking(wsId, ws, p.uid); result = 'cancelled'; }
  if (ev === 'BOOKING_RESCHEDULED') await dropBooking(wsId, ws, p.rescheduleUid);
  if (ev === 'BOOKING_CREATED' || ev === 'BOOKING_RESCHEDULED') result = await scheduleBooking(wsId, ws, p);
  // A booking handed to another person: the old owner's bot goes (unless it
  // has joined), and the new owner's notetaker joins their new meeting.
  if (ev === 'BOOKING_REASSIGNED') {
    await dropBooking(wsId, ws, p.uid);
    result = await scheduleBooking(wsId, ws, p, { reassigned: true });
  }
  save();
  console.log('calcom', wsId, ev, result);
  send(res, 200, { ok: true, result });
}

// --- routes ----------------------------------------------------------------

// Who may use the notetaker: the workspace's Notetaker group (People page) or
// its admins. Recordings filed on a CRM contact also open for CRM users.
const hasNotetaker = (c) => c.groups.some((g) => g === 'admins' || g === 'app-notetaker' || g === 'app-notetaker-admin');
// The phone: the workspace's Phone group; its admins see every call and
// scorecard in the workspace and set the coaching playbook.
const hasPhone = (c) => c.groups.some((g) => g === 'admins' || g === 'app-phone' || g === 'app-phone-admin');
const hasPhoneAdmin = (c) => c.groups.some((g) => g === 'admins' || g === 'app-phone-admin');
// Hidden items open for their owner, Phone admins (calls) and workspace
// admins (meetings).
const seesHidden = (c, b) => (isCall(b) ? hasPhoneAdmin(c) : c.groups.includes('admins'));
function teamCall(c, id) {
  if (!CALL_ID.test(id) || !hasPhoneAdmin(c)) return null;
  for (const [k, list] of Object.entries(state.bots)) {
    if (!k.startsWith(c.id + '|')) continue;
    const b = list.find((x) => x.id === id && isCall(x));
    if (b) return b;
  }
  return fromStore(id, (r) => r.ws === c.id && isCall(r.b));
}

// A seller's line, for their browser panel: where to connect and the line's
// own login (phone.json), and which numbers their calls show.
function phoneLine(c, res) {
  if (!hasPhone(c)) return send(res, 403, { error: 'You don\'t have the Phone yet. Ask your workspace admin to add it for you on the People page.' });
  const p = phone[c.id];
  const l = p?.lines?.[c.email];
  if (!l) return send(res, 404, { error: 'You don\'t have a phone line yet. Ask your admin to add one for you.' });
  send(res, 200, { wsUrl: p.wsUrl, uri: l.uri, user: l.user, password: l.password, numbers: l.numbers || [], dial: l.dial || [], admin: hasPhoneAdmin(c) });
}

// The coaching playbook (Phone settings, admins).
async function playbook(c, req, res) {
  if (req.method === 'GET') return send(res, 200, { playbook: playbookOf(c.id), custom: Boolean(state.phone?.[c.id]?.playbook), defaultPlaybook: DEFAULT_PLAYBOOK, canEdit: hasPhoneAdmin(c), minS: COACH_MIN_S, max: PLAYBOOK_MAX });
  if (!hasPhoneAdmin(c)) return send(res, 403, { error: 'Only Phone admins can change the playbook.' });
  const body = await readJson(req, 96 * 1024);
  const text = String(body.playbook ?? '').replace(/\r/g, '').trim().slice(0, PLAYBOOK_MAX);
  state.phone = state.phone || {};
  state.phone[c.id] = { ...(state.phone[c.id] || {}), playbook: text || undefined, by: c.email, at: new Date().toISOString() };
  save();
  buildGuide(c.id).catch((e) => console.error('call guide', c.id, e.message));
  send(res, 200, { playbook: playbookOf(c.id), custom: Boolean(text) });
}

// The Guide tab: the playbook as sections, made by Claude once per playbook
// version and kept in state.phone[ws].guide. While it is being made (or when
// it can't be), the answer says so and the panel asks again later.
const GUIDE_RETRY_MS = 10 * 60_000;
const guideBusy = new Set();
const guideKey = (wsId) => sha256(`guide-v3\n${playbookOf(wsId)}`);
const guideOf = (wsId) => {
  const g = state.phone?.[wsId]?.guide;
  return g?.key === guideKey(wsId) ? { sections: g.sections } : null;
};
async function buildGuide(wsId) {
  if (!ANTHROPIC_KEY || guideBusy.has(wsId)) return;
  const key = guideKey(wsId);
  const p = state.phone?.[wsId] || {};
  if (p.guide?.key === key) return;
  if (p.guideFail?.key === key && Date.now() - Date.parse(p.guideFail.at) < GUIDE_RETRY_MS) return;
  guideBusy.add(wsId);
  try {
    const r = await claudeJson(`guide:${wsId}`, GUIDE_SYSTEM, `The playbook:\n${playbookOf(wsId)}`, GUIDE_SCHEMA);
    state.phone = state.phone || {};
    const cur = state.phone[wsId] || {};
    if (guideKey(wsId) !== key) return; // the playbook changed meanwhile
    if (r.error) {
      state.phone[wsId] = { ...cur, guideFail: { key, at: new Date().toISOString(), error: r.error } };
    } else {
      state.phone[wsId] = { ...cur, guide: { key, at: new Date().toISOString(), model: r.model, ...normalizeGuide(r.out) }, guideFail: undefined };
      console.log('call guide ready', wsId, r.model, r.usage);
    }
    save();
  } finally {
    guideBusy.delete(wsId);
  }
}
function guide(c, res) {
  const g = guideOf(c.id);
  if (g) return send(res, 200, { ready: true, guide: g });
  if (!ANTHROPIC_KEY) return send(res, 200, { ready: false, off: true });
  buildGuide(c.id).catch((e) => console.error('call guide', c.id, e.message));
  send(res, 200, { ready: false });
}

// Before a call: this customer's history with the team (by CRM person, or
// by number, looked up in the CRM when no person is given).
async function phoneContext(c, url, res) {
  let personId = String(url.searchParams.get('person') || '');
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(personId)) personId = '';
  const digits = localDigits(url.searchParams.get('number'));
  if (!personId && !digits) return send(res, 400, { error: 'A person or a number is needed.' });
  let name = '';
  const ws = workspaces[c.id];
  if (ws) {
    try {
      const filter = personId ? `id[eq]:"${personId}"` : `phones.primaryPhoneNumber[like]:"%${digits}%"`;
      const r = await crm(ws, 'GET', `/rest/people?limit=1&depth=0&filter=${encodeURIComponent(filter)}`);
      const p = r.ok ? records(r.data)[0] : null;
      if (p) { personId = p.id; name = personContact(p).name; }
    } catch (e) { console.error('phone context lookup', c.id, e.message); }
  }
  send(res, 200, { name, ...historyFor(c.id, null, { personId, digits }, c.email) });
}

// Remember who has the notetaker, as their workspace's Caddy last saw them:
// bookings are joined only for hosts who have it.
function seen(c) {
  const k = personKey(c.id, c.email);
  const p = (state.people[k] = state.people[k] || {});
  const access = hasNotetaker(c);
  const stale = !p.seenAt || Date.now() - Date.parse(p.seenAt) > 3600_000;
  if (p.access !== access || stale || (c.name && p.name !== c.name)) {
    p.access = access;
    if (c.name) p.name = c.name;
    p.seenAt = new Date().toISOString();
    if (p.auto === undefined) p.auto = true;
    save();
  }
}

function caller(req) {
  // Calls from a share link (outside the sign-in gate) never act as a person.
  if (req.headers['x-notetaker-share'] !== undefined) return null;
  const id = String(req.headers['x-notetaker-workspace'] || '');
  const ws = workspaces[id];
  const key = String(req.headers['x-notetaker-key'] || '');
  if (!ws || !key || !sameHex(sha256(key), ws.keySha256)) return null;
  const email = String(req.headers['x-person-email'] || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) return null;
  const groups = String(req.headers['x-person-groups'] || '').split('|').filter(Boolean);
  return { id, ws, email, groups, name: String(req.headers['x-person-name'] || '').slice(0, 120) };
}

async function me(c, res) {
  const conn = zoomConnection(c.id, c.ws, c.email);
  const list = (state.bots[personKey(c.id, c.email)] || []).slice(0, MAX_LISTED);
  const bots = await Promise.all(list.map(async (b) => {
    // A meeting that has ended doesn't change in Attendee any more.
    const r = b.ended ? null : await attendee(c.ws, 'GET', `/api/v1/bots/${encodeURIComponent(b.id)}`).catch(() => null);
    const st = b.ended ? (b.ended.recorded ? 'ended' : 'failed') : (r?.ok ? r.data.state : 'unknown');
    const has = b.ended ? b.ended.recorded : recorded(r?.data);
    return {
      id: b.id, platform: b.platform, meetingUrl: b.url, createdAt: b.createdAt, joinAt: b.joinAt || null,
      title: b.title || null,
      booking: b.booking ? { title: b.booking.title } : null,
      guest: !b.contact && b.guests?.length ? (b.guests[0].name || b.guests[0].email) : null,
      contact: b.contact ? { type: b.contact.type, name: b.contact.name } : null, filed: Boolean(b.noteId),
      state: st, status: b.ended ? b.ended.status : describe(r?.data), active: ACTIVE.has(st), scheduled: st === 'scheduled',
      // Attendee is done with it but the gateway hasn't filed the meeting yet
      // (up to about a minute): the page keeps checking until it appears.
      settling: !b.ended && !PENDING.has(st),
      reason: b.ended ? b.ended.reason : (r?.ok && !PENDING.has(st) && !has ? reason(r.data) : null),
      hasRecording: has, meeting: Boolean(b.v && has), stage: stage(b),
      kind: b.kind || 'meeting', call: isCall(b) ? callCard(b) : null,
    };
  }));
  send(res, 200, {
    botName: c.ws.botName || 'Notetaker',
    crm: hasCrm(c),
    platforms: platformsOf(c.ws),
    zoomReady: Boolean(zoomClientIdOf(c.ws)),
    zoom: conn ? { connected: true, connectedAt: conn.connectedAt } : { connected: false },
    bookings: Boolean(c.ws.calcomSecret),
    auto: state.people[personKey(c.id, c.email)]?.auto !== false,
    notices: state.people[personKey(c.id, c.email)]?.notices || [],
    bots,
  });
}

function zoomConnect(c, res) {
  if (!platformsOf(c.ws).includes('zoom')) return send(res, 403, { error: 'Zoom isn\'t turned on for this workspace.' });
  const clientId = zoomClientIdOf(c.ws);
  if (!clientId) return send(res, 503, { error: 'Zoom isn\'t set up for this workspace yet. Ask your admin.' });
  const st = sign({ ws: c.id, email: c.email, n: b64u(randomBytes(9)), exp: Date.now() + STATE_TTL_MS });
  const url = new URL('https://zoom.us/oauth/authorize');
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', REDIRECT_URI);
  url.searchParams.set('state', st);
  send(res, 200, { url: url.href });
}

async function zoomDisconnect(c, res) {
  const k = personKey(c.id, c.email);
  const conn = state.connections[k];
  if (conn?.connectionId) {
    const r = await attendee(c.ws, 'DELETE', `/api/v1/zoom_oauth_connections/${encodeURIComponent(conn.connectionId)}`).catch(() => null);
    if (r && !r.ok && r.status !== 404) console.error('disconnect failed', c.id, r.status);
  }
  delete state.connections[k];
  save();
  send(res, 200, { ok: true });
}

async function sendBot(c, req, res) {
  const body = await readJson(req);
  const m = platformOf(body.meetingUrl);
  const allowed = platformsOf(c.ws);
  if (!m) return send(res, 400, { error: `That doesn't look like a ${namesOr(allowed)} meeting link.` });
  if (!allowed.includes(m.platform)) return send(res, 400, { error: `This workspace records ${namesOr(allowed)} meetings, not ${platformName[m.platform]}.` });
  // Optional CRM contact the recording is filed to (a person or a company).
  let contact = null;
  const ct = body.contact;
  if (ct && hasCrm(c)) {
    if (!['person', 'company'].includes(ct.type) || !/^[0-9a-f-]{36}$/.test(String(ct.id))) return send(res, 400, { error: 'Pick the contact from the list.' });
    contact = { type: ct.type, id: ct.id, name: String(ct.name || '').slice(0, 120),
      companyId: /^[0-9a-f-]{36}$/.test(String(ct.companyId || '')) ? ct.companyId : null };
  }
  const k = personKey(c.id, c.email);
  const conn = zoomConnection(c.id, c.ws, c.email);
  if (m.platform === 'zoom' && !conn) return send(res, 409, { error: 'Connect your Zoom account first: Settings (the gear) → Connect Zoom.' });

  // At most two bots at a time per person.
  const mine = state.bots[k] || [];
  let active = 0;
  for (const b of mine.filter((x) => !isCall(x) && !x.ended).slice(0, 5)) {
    const r = await attendee(c.ws, 'GET', `/api/v1/bots/${encodeURIComponent(b.id)}`).catch(() => null);
    if (r?.ok && ACTIVE.has(r.data.state)) active++; // scheduled bookings don't count
  }
  if (active >= MAX_ACTIVE_PER_PERSON) return send(res, 429, { error: 'You already have two notetakers running. Wait for one to finish.' });

  const payload = {
    meeting_url: m.url,
    bot_name: c.ws.botName || 'Notetaker',
    ...RECORD_SETTINGS,
    metadata: { workspace: c.id, email: c.email },
  };
  if (m.platform === 'zoom') {
    payload.zoom_settings = { onbehalf_token: { zoom_oauth_connection_user_id: conn.zoomUserId } };
  }
  const r = await attendee(c.ws, 'POST', '/api/v1/bots', payload);
  if (!r.ok) {
    console.error('create bot failed', c.id, r.status, JSON.stringify(r.data).slice(0, 300));
    return send(res, 502, { error: 'The notetaker could not be started. Try again in a minute; if it keeps failing, tell your admin.' });
  }
  mine.unshift({ id: r.data.id, v: 2, platform: m.platform, url: m.url, createdAt: new Date().toISOString(), contact, by: c.name || c.email });
  keepNewest(k, mine);
  save();
  send(res, 201, { id: r.data.id, status: describe(r.data) });
}

async function setAuto(c, req, res) {
  const body = await readJson(req);
  const p = (state.people[personKey(c.id, c.email)] = state.people[personKey(c.id, c.email)] || {});
  p.auto = body.on !== false;
  save();
  send(res, 200, { auto: p.auto });
}

function ownBot(c, id) {
  return (state.bots[personKey(c.id, c.email)] || []).find((b) => b.id === id)
    || fromStore(id, (r) => r.ws === c.id && r.owner === c.email);
}
// A recording filed to a CRM contact is the team's: anyone in the workspace
// with CRM access may download it (the note in Twenty links here), unless
// its owner hid it.
function sharedBot(c, id) {
  if (!hasCrm(c)) return null;
  const open = (b) => Boolean(b.contact) && (!b.hidden || seesHidden(c, b));
  for (const [k, list] of Object.entries(state.bots)) {
    if (!k.startsWith(c.id + '|')) continue;
    const b = list.find((x) => x.id === id && open(x));
    if (b) return b;
  }
  return fromStore(id, (r) => r.ws === c.id && open(r.b));
}

async function leaveBot(c, id, res) {
  const own = ownBot(c, id);
  if (!own || isCall(own)) return send(res, 404, { error: 'Not found' });
  const g = await attendee(c.ws, 'GET', `/api/v1/bots/${encodeURIComponent(id)}`).catch(() => null);
  if (g?.ok && g.data.state === 'scheduled') {
    // A booking that hasn't started: don't record it.
    const d = await attendee(c.ws, 'DELETE', `/api/v1/bots/${encodeURIComponent(id)}`);
    if (!d.ok && d.status !== 404) return send(res, 502, { error: 'Could not cancel the notetaker.' });
    const k = personKey(c.id, c.email);
    state.bots[k] = (state.bots[k] || []).filter((b) => b.id !== id);
    store.remove(id);
    synced.delete(id);
    save();
    return send(res, 200, { ok: true, skipped: true });
  }
  const r = await attendee(c.ws, 'POST', `/api/v1/bots/${encodeURIComponent(id)}/leave`, {});
  send(res, r.ok ? 200 : 502, r.ok ? { ok: true } : { error: 'Could not stop the notetaker.' });
}

// The recording, from the notetaker's storage: as a download, or inline for the
// meeting page's player (with Range, so it can seek).
const signedUrls = new Map(); // bot id -> { url, until }
async function storageUrl(ws, id) {
  const hit = signedUrls.get(id);
  if (hit && hit.until > Date.now()) return hit.url;
  const r = await attendee(ws, 'GET', `/api/v1/bots/${encodeURIComponent(id)}/recording`);
  if (!r.ok || !r.data?.url) return null;
  // The signed URL points at the storage container on this network.
  const u = new URL(r.data.url);
  if (u.hostname !== 'storage') throw new Error('unexpected storage address');
  signedUrls.set(id, { url: u.href, until: Date.now() + 5 * 60_000 });
  if (signedUrls.size > 200) signedUrls.delete(signedUrls.keys().next().value);
  return u.href;
}
async function recording(c, id, req, res, inline) {
  const b = ownBot(c, id) || sharedBot(c, id) || teamCall(c, id);
  if (!b) return send(res, 404, 'Not found');
  return streamRecording(c.ws, b, req, res, inline);
}
// The storage's signed URL never leaves the gateway: the browser only ever
// sees the gateway's /video or /recording path.
async function streamRecording(ws, b, req, res, inline) {
  const id = b.id;
  if (isCall(b)) {
    const f = callFile(wsOfCall(id), id, b.call.voicemail ? '-vm' : '');
    return streamFile(f, req, res, 'audio/wav', inline ? 'inline' : `attachment; filename="call-${(b.createdAt || '').slice(0, 10) || 'phone'}.wav"`);
  }
  const url = await storageUrl(ws, id);
  if (!url) return send(res, 404, 'No recording yet');
  const range = String(req.headers.range || '');
  // Node's http client: undici's fetch crashes the process when a viewer
  // cuts the stream mid-way (seeks or leaves).
  const day = (b.createdAt || '').slice(0, 10) || 'meeting';
  const up = httpRequest(url, { headers: /^bytes=\d*-\d*$/.test(range) ? { Range: range } : {}, timeout: 30_000 }, (file) => {
    file.socket?.setTimeout(0); // a paused player may stop reading for a long time
    if (file.statusCode !== 200 && file.statusCode !== 206) {
      file.resume();
      signedUrls.delete(id);
      if (!res.headersSent) send(res, file.statusCode === 416 ? 416 : 502, 'Recording unavailable');
      return;
    }
    const h = {
      'Content-Type': 'video/mp4',
      'Content-Disposition': inline ? 'inline' : `attachment; filename="meeting-${day}-${b.platform}.mp4"`,
      'Cache-Control': 'private, no-store',
      'Accept-Ranges': 'bytes',
    };
    if (file.headers['content-length']) h['Content-Length'] = file.headers['content-length'];
    if (file.headers['content-range']) h['Content-Range'] = file.headers['content-range'];
    res.writeHead(file.statusCode, h);
    file.on('error', () => res.destroy());
    file.pipe(res);
  });
  up.on('timeout', () => up.destroy(new Error('storage timeout')));
  up.on('error', () => {
    signedUrls.delete(id);
    if (!res.headersSent && !res.destroyed) send(res, 502, 'Recording unavailable');
    else res.destroy();
  });
  res.on('close', () => up.destroy());
  up.end();
}

// A file on this server, whole or the byte range asked for.
function streamFile(file, req, res, type, disposition) {
  let size;
  try { size = statSync(file).size; } catch { return send(res, 404, 'No recording'); }
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
  let start = 0, end = size - 1, status = 200;
  if (m && (m[1] || m[2])) {
    if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(Number(m[2]), size - 1); } else start = Math.max(0, size - Number(m[2]));
    if (start > end || start >= size) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
    status = 206;
  }
  const h = { 'Content-Type': type, 'Content-Disposition': disposition, 'Cache-Control': 'private, no-store', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 };
  if (status === 206) h['Content-Range'] = `bytes ${start}-${end}/${size}`;
  res.writeHead(status, h);
  const s = createReadStream(file, { start, end });
  s.on('error', () => res.destroy());
  res.on('close', () => s.destroy());
  s.pipe(res);
}

// Where a recorded meeting stands after the call, for the page.
function stage(b) {
  if (!b.v || !b.ended?.recorded) return null;
  if (!b.tx?.final) return 'transcribing';
  if (!b.sum?.final) return 'summarizing';
  return 'ready';
}

// The meeting page's data: same access as the recording.
async function meeting(c, id, res) {
  const own = ownBot(c, id);
  const b = own || sharedBot(c, id) || teamCall(c, id);
  if (!b) return send(res, 404, { error: 'This meeting isn\'t yours, or it was removed. Recordings filed on a CRM contact open for everyone with CRM access.' });
  const m = loadMeeting(id) || {};
  let st = b.ended ? null : await attendee(c.ws, 'GET', `/api/v1/bots/${encodeURIComponent(id)}`).catch(() => null);
  st = st?.ok ? st.data : null;
  const out = {
    id, title: meetingTitle(b), platform: b.platform, platformName: platformName[b.platform] || 'Meeting',
    when: b.joinAt || b.createdAt, by: b.by || null,
    contact: b.contact ? { type: b.contact.type, name: b.contact.name } : null,
    booking: b.booking ? { title: b.booking.title } : null,
    hasRecording: b.ended ? Boolean(b.ended.recorded && !b.expired) : recorded(st),
    status: b.ended ? b.ended.status : describe(st), reason: b.expired ? `The recording was removed after ${KEEP_CALL_DAYS} days; the transcript and summary are kept.` : b.ended?.reason || null,
    stage: stage(b), legacy: !b.v, type: b.type || '', durationS: b.durationS || m.durationS || 0,
    txAt: b.tx?.at || null,
    transcriptFailed: Boolean(b.tx?.failed), summaryOff: b.sum?.off || null, summaryFailed: Boolean(b.sum?.failed),
    lines: m.lines || [], summary: m.summary || null,
    mine: Boolean(own),
    kind: b.kind || 'meeting',
    hidden: Boolean(b.hidden),
  };
  if (isCall(b)) {
    out.call = { ...callCard(b), sellerNumber: prettyNumber(b.call.sellerNumber), tel: b.call.customer || '' };
    out.progress = b.progress ? { outcome: b.progress.outcome, callBack: b.progress.callBack, reached: b.progress.reached } : null;
    // The scorecard: for the seller and the phone admins only.
    if (own || hasPhoneAdmin(c)) {
      out.talk = m.talk || null;
      out.talkTarget = TALK_TARGET;
      out.scorecard = m.scorecard || null;
      out.coachOff = b.coach?.off || null;
      out.coachFailed = Boolean(b.coach?.failed);
      out.coaching = !b.coach?.final && Boolean(b.ended?.recorded);
    }
  }
  if (own) {
    out.recap = b.recap?.sentAt ? { sentAt: b.recap.sentAt } : null;
    out.hasNote = Boolean(b.noteId);
    out.canDelete = Boolean(b.ended);
    out.canHide = Boolean(b.ended);
    out.noteRemoved = Boolean(b.noteRemoved);
    out.sent = (b.sent || []).map((x) => ({ at: x.at, to: x.to }));
    out.mail = Boolean(c.ws.smtp?.password);
    out.canRetry = Boolean(b.v && b.ended?.recorded && b.done && ((b.tx?.failed && (isCall(b) || Date.now() - Date.parse(b.ended.at) < AUDIO_KEPT_MS)) || (b.sum?.failed && m.lines?.length) || (b.sum?.off === 'no key' && ANTHROPIC_KEY && m.lines?.length) || b.coach?.failed));
    if (b.v && b.ended?.recorded) out.share = shareInfo(c.id, c.ws, b);
    if (out.mail && out.hasRecording && !isCall(b)) {
      out.draft = recapMail(c.ws, b, m, { forOwner: false });
      out.fromName = senderName(c);
      out.recipients = await recipients(c.ws, b).catch(() => []);
    }
  }
  send(res, 200, out);
}

// Who the recap could go to: the booking's guests and the CRM contact. The
// meeting platforms don't give participants' email addresses.
async function recipients(ws, b) {
  const out = new Map();
  for (const g of b.guests || []) out.set(g.email, { email: g.email, name: g.name || '' });
  if (b.contact?.type === 'person') {
    if (b.contactEmail === undefined) {
      const f = `id[eq]:"${b.contact.id}"`;
      const r = await crm(ws, 'GET', `/rest/people?limit=1&depth=0&filter=${encodeURIComponent(f)}`).catch(() => null);
      const p = r?.ok ? records(r.data)[0] : null;
      b.contactEmail = String(p?.emails?.primaryEmail || '').toLowerCase();
      if (r?.ok) save();
    }
    if (b.contactEmail && !out.has(b.contactEmail)) out.set(b.contactEmail, { email: b.contactEmail, name: b.contact.name });
  }
  return [...out.values()];
}

const senderName = (c) => `${c.name || c.email} via ${c.ws.smtp?.fromName || c.ws.botName || 'Notetaker'}`;

// "Send to participants": the owner reviewed (and maybe edited) the recap.
// One email per person, from "<owner> via <sender name>", replies to the owner.
async function sendRecap(c, id, req, res) {
  const b = ownBot(c, id);
  if (!b) return send(res, 404, { error: 'Only the person who sent the notetaker can send its recap.' });
  if (!c.ws.smtp?.password) return send(res, 503, { error: 'Email isn\'t set up for this workspace. Ask your admin.' });
  if (!b.ended?.recorded) return send(res, 409, { error: 'This meeting has no recording.' });
  const body = await readJson(req, 64 * 1024);
  const to = [...new Set((Array.isArray(body.to) ? body.to : []).map((x) => String(x).trim().toLowerCase()))].filter(Boolean);
  if (!to.length) return send(res, 400, { error: 'Add at least one email address.' });
  if (to.length > 25) return send(res, 400, { error: 'At most 25 people at a time.' });
  const bad = to.filter((x) => !EMAIL.test(x));
  if (bad.length) return send(res, 400, { error: `Not an email address: ${bad.slice(0, 3).join(', ')}` });
  const subject = String(body.subject || '').trim().slice(0, 200);
  const text = String(body.text || '').replace(/\r/g, '').trim().slice(0, 20000);
  if (!subject || !text) return send(res, 400, { error: 'The subject and message can\'t be empty.' });
  // "Include a link to the recording": the meeting's share link goes in the
  // email. With no link on, one is turned on for invited addresses only (with
  // a code by email), for the default time; with a link limited to invited
  // addresses, the people this goes to are added. Only once an email is sent.
  let sh = liveShare(b);
  const fresh = Boolean(body.withShareLink && !sh);
  if (body.withShareLink && !b.v) return send(res, 409, { error: 'This meeting can\'t be shared: it was recorded before sharing existed.' });
  if (fresh) sh = { sid: b64u(randomBytes(9)), at: new Date().toISOString(), exp: new Date(Date.now() + SHARE_DEFAULT_DAYS * 86400_000).toISOString(), verify: true, emails: [] };
  const linked = Boolean(sh && (body.withShareLink || text.includes(shareToken(c.id, sh.sid))));
  if (linked && sh.verify && new Set([...sh.emails, ...to]).size > MAX_INVITED) return send(res, 400, { error: `The share link allows at most ${MAX_INVITED} people.` });
  const mailText = body.withShareLink && !text.includes(shareToken(c.id, sh.sid)) ? withShareLink(c.ws, text, shareUrl(c.id, c.ws, sh), sh) : text;
  const sent = [], failed = [];
  for (const addr of to) {
    try {
      await smtpSend(c.ws.smtp, { fromName: senderName(c), to: addr, replyTo: c.email, subject, text: mailText + '\n' });
      sent.push(addr);
    } catch (e) {
      console.error('recap to participant failed', c.id, id, e.message);
      failed.push(addr);
    }
  }
  if (sent.length) {
    b.sent = [...(b.sent || []), { at: new Date().toISOString(), to: sent, ...(linked ? { link: true } : {}) }].slice(-20);
    // Whoever got the link in this email may open it.
    if (linked && sh.verify) sh.emails = [...new Set([...sh.emails, ...sent])];
    if (fresh) { b.share = sh; console.log('share on', c.id, id, `${sh.emails.length} invited (with the recap)`, sh.exp); }
    save();
  }
  console.log('recap sent to participants', c.id, id, sent.length, 'ok', failed.length, 'failed', linked ? 'with the link' : 'no link');
  send(res, failed.length && !sent.length ? 502 : 200, { sent, failed, share: shareInfo(c.id, c.ws, b) });
}

// --- meetings home ----------------------------------------------------------------
// My meetings: the person's own (not the live or scheduled ones: /gw/me has
// those). Team meetings: every meeting in the workspace filed on a CRM
// contact, for people with CRM access (the same rule as opening one).
function meetingCard(b, owner) {
  return {
    id: b.id, title: meetingTitle(b), platform: b.platform, platformName: platformName[b.platform] || 'Meeting',
    kind: b.kind || 'meeting',
    when: b.joinAt || b.createdAt, by: b.by || owner,
    contact: b.contact?.name || (b.guests?.[0]?.name || b.guests?.[0]?.email) || null,
    type: b.type || '', durationS: b.durationS || 0, thumb: Boolean(b.thumb),
    hasRecording: Boolean(b.ended?.recorded && !b.expired), reason: b.ended?.reason || null, status: b.ended?.status || null,
    stage: stage(b), meeting: Boolean(b.v && b.ended?.recorded), legacy: !b.v,
    call: isCall(b) ? callCard(b) : null,
    hidden: Boolean(b.hidden),
  };
}
const callCard = (b) => ({ direction: b.call.direction, number: prettyNumber(b.call.customer), status: b.call.status, talkS: b.call.talkS });
// Who a list shows: the person's own items, or the team's (items filed on
// a CRM contact for CRM users; every call for Phone admins). Hidden items
// show to their owner and to the admins who may open them.
const listWho = (c, scope, calls) => (scope === 'team'
  ? { ws: c.id, team: { crm: hasCrm(c), calls: calls && hasPhoneAdmin(c), me: c.email, hiddenCalls: hasPhoneAdmin(c), hiddenMeetings: c.groups.includes('admins') } }
  : { ws: c.id, owner: c.email });
function meetings(c, url, res) {
  const scope = url.searchParams.get('scope') === 'team' ? 'team' : 'mine';
  const q = (url.searchParams.get('q') || '').trim().toLowerCase().slice(0, 100);
  try { syncStore(); } catch { /* the store has what it had */ }
  const who = listWho(c, scope, true);
  if (!q) return send(res, 200, { scope, crm: hasCrm(c), meetings: store.page({ who, size: 100 }).rows.map((r) => meetingCard(r.b, r.owner)) });
  // Search: items whose transcript, title or contact has every word; hits
  // are the lines that have them all.
  const words = q.split(/\s+/).filter(Boolean).slice(0, 8);
  const has = (t) => { const x = String(t || '').toLowerCase(); return words.every((w) => x.includes(w)); };
  const results = [];
  let moments = 0;
  for (const { b, owner } of store.page({ who, q, size: 50 }).rows) {
    const m = b.v ? loadMeeting(b.id) : null;
    const hits = (m?.lines || []).filter((l) => has(l.text)).slice(0, 5).map((l) => ({ t: l.t, s: l.s, text: l.text.slice(0, 300) }));
    moments += hits.length;
    results.push({ ...meetingCard(b, owner), hits });
  }
  send(res, 200, { scope, crm: hasCrm(c), q, words, moments, results });
}

// One page of the Conversations tabs (Meetings or Calls), searched, filtered
// and sorted by the store. Scores show only on the person's own calls, or to
// Phone admins.
const CALL_OUTCOMES = ['talked', 'call back', 'meeting booked', 'not interested', 'wrong person', 'left a voicemail'];
function conversations(c, url, res) {
  const p = url.searchParams;
  const kind = p.get('kind') === 'call' ? 'call' : 'meeting';
  if (kind === 'call' ? !hasPhone(c) : !hasNotetaker(c)) return send(res, 403, { error: 'Not available.' });
  const scope = p.get('scope') === 'team' ? 'team' : 'mine';
  const admin = hasPhoneAdmin(c);
  const seesScores = scope === 'mine' || admin;
  const str = (k, n = 80) => String(p.get(k) || '').trim().slice(0, n);
  const f = {
    contact: str('contact'),
    call: ['out', 'in', 'voicemail'].includes(p.get('call')) ? p.get('call') : '',
    outcome: CALL_OUTCOMES.includes(p.get('outcome')) ? p.get('outcome') : '',
    score: seesScores ? Number(p.get('score')) || 0 : 0,
    length: Number(p.get('length')) || 0,
    days: Number(p.get('days')) || 0,
    seller: scope === 'team' ? str('seller') : '',
  };
  let sort = str('sort', 20) || 'when';
  if (sort === 'score' && !seesScores) sort = 'when';
  try { syncStore(); } catch { /* the store has what it had */ }
  const r = store.page({
    who: listWho(c, scope, kind === 'call'), kind, q: str('q', 100), view: str('view', 20) || 'all', type: kind === 'meeting' ? str('type', 40) : '',
    f, sort, desc: p.get('dir') !== 'asc', page: p.get('page'), size: p.get('size'),
  });
  // With a search: up to 2 transcript lines on each row that have every word.
  const words = str('q', 100).toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
  const hitsOf = (b) => {
    if (!words.length || !b.v) return [];
    const has = (t) => { const x = String(t || '').toLowerCase(); return words.every((w) => x.includes(w)); };
    return (loadMeeting(b.id)?.lines || []).filter((l) => has(l.text)).slice(0, 2).map((l) => ({ t: l.t, s: l.s, text: l.text.slice(0, 200) }));
  };
  const rows = r.rows.map(({ b, owner }) => ({
    ...meetingCard(b, owner),
    hits: hitsOf(b),
    contactCompany: b.contact?.company || null,
    progress: b.progress ? { outcome: b.progress.outcome, callBack: b.progress.callBack } : null,
    score: Number.isFinite(b.score) && (owner === c.email || admin) ? b.score : null,
    mine: owner === c.email,
  }));
  send(res, 200, { kind, scope, total: r.total, page: r.page, pages: r.pages, size: r.size, rows, types: kind === 'meeting' ? MEETING_TYPES.filter((t) => t !== 'Other') : [], seesScores, admin, canTeam: hasCrm(c) || (kind === 'call' && admin) });
}
function thumb(c, id, res) {
  const b = ownBot(c, id) || sharedBot(c, id);
  if (!b?.thumb) return send(res, 404, 'No thumbnail');
  let img;
  try { img = readFileSync(thumbPath(id)); } catch { return send(res, 404, 'No thumbnail'); }
  res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': img.length, 'Cache-Control': 'private, max-age=86400' });
  res.end(img);
}

// Delete a meeting (only the person who sent the notetaker): Attendee
// deletes the recording, transcript and saved audio (delete_data); the gateway
// deletes the transcript, summary and thumbnail here, and, unless they untick it,
// the meeting's note in the CRM. Attendee keeps a bare record that the bot
// existed (link, times), with no content.
async function deleteMeeting(c, id, req, res) {
  const k = personKey(c.id, c.email);
  const b = (state.bots[k] || []).find((x) => x.id === id) || fromStore(id, (r) => r.ws === c.id && r.owner === c.email);
  if (!b) return send(res, 404, { error: 'Only the person who sent the notetaker can delete this meeting.' });
  const body = await readJson(req);
  if (isCall(b)) {
    for (const f of callFiles(c.id, id)) {
      try { unlinkSync(f); } catch (e) {
        if (e.code === 'ENOENT') continue;
        console.error('call delete failed', c.id, id, e.message);
        return send(res, 502, { error: 'The recording could not be deleted. Try again in a minute; if it keeps failing, tell your admin.' });
      }
    }
  } else {
    if (!b.ended) {
      const g = await attendee(c.ws, 'GET', `/api/v1/bots/${encodeURIComponent(id)}`).catch(() => null);
      if (g?.ok && PENDING.has(g.data.state)) return send(res, 409, { error: 'The notetaker is still in this meeting. Stop it first, then delete.' });
    }
    const r = await attendee(c.ws, 'POST', `/api/v1/bots/${encodeURIComponent(id)}/delete_data`, {}).catch((e) => ({ ok: false, status: 0, data: { error: e.message } }));
    if (!r.ok && r.status !== 404 && !/already|data_deleted|state/i.test(JSON.stringify(r.data || ''))) {
      console.error('delete failed', c.id, id, r.status, JSON.stringify(r.data).slice(0, 200));
      return send(res, 502, { error: 'The recording could not be deleted. Try again in a minute; if it keeps failing, tell your admin.' });
    }
  }
  deletedIds.add(id);
  signedUrls.delete(id);
  for (const f of [meetingPath(id), thumbPath(id)]) { try { unlinkSync(f); } catch { /* none */ } }
  let note = 'none';
  if (b.noteId && body.crmNote !== false) {
    const d = await crm(c.ws, 'DELETE', `/rest/notes/${b.noteId}`).catch(() => null);
    note = d?.ok ? 'deleted' : 'kept';
    if (!d?.ok) console.error('note delete failed', c.id, id, d?.status);
  } else if (b.noteId) note = 'kept';
  state.bots[k] = (state.bots[k] || []).filter((x) => x.id !== id);
  store.remove(id);
  synced.delete(id);
  save();
  console.log('meeting deleted', c.id, id, `note ${note}`);
  send(res, 200, { ok: true, note });
}

// Hide a meeting or call from the team, or show it again (only its owner).
// Hiding takes its CRM note down unless they untick it; showing it again
// files the note again.
async function setHidden(c, id, req, res) {
  const b = ownBot(c, id);
  if (!b) return send(res, 404, { error: 'Only the person who recorded it can hide it.' });
  if (!b.ended) return send(res, 409, { error: 'It can be hidden once it has ended.' });
  const body = await readJson(req);
  let note = 'none';
  if (body.hidden !== false) {
    b.hidden = { at: new Date().toISOString() };
    const nid = b.noteId || b.notePending;
    if (nid && body.crmNote !== false) {
      const d = await crm(c.ws, 'DELETE', `/rest/notes/${nid}`).catch(() => null);
      if (d?.ok || d?.status === 404) {
        delete b.noteId; delete b.notePending; delete b.noteGaveUp; b.noteTries = 0;
        b.noteRemoved = true;
        note = 'removed';
      } else {
        note = 'kept';
        console.error('note delete failed', c.id, id, d?.status);
      }
    } else if (nid) note = 'kept';
  } else {
    delete b.hidden;
    if (b.noteRemoved || ((b.contact || b.guests?.length) && !b.noteId && !b.noteGaveUp)) {
      delete b.noteRemoved;
      b.done = false;
      note = 'filing';
    }
  }
  save();
  if (!b.done) processMeetings().catch(() => {});
  console.log(b.hidden ? 'hidden from the team' : 'shown to the team', c.id, id, `note ${note}`);
  send(res, 200, { hidden: Boolean(b.hidden), note });
}

// Try a failed transcript or summary again (the owner, from the page).
function retry(c, id, res) {
  const b = ownBot(c, id);
  if (!b?.v || !b.ended?.recorded || !b.done) return send(res, 409, { error: 'Nothing to try again.' });
  if (b.tx?.failed && (isCall(b) || Date.now() - Date.parse(b.ended.at) < AUDIO_KEPT_MS)) b.tx = { tries: 0 };
  if (b.sum?.failed || b.sum?.off === 'no key') b.sum = { tries: 0 };
  if (b.coach?.failed || (b.coach?.off === 'no key' && ANTHROPIC_KEY)) b.coach = { tries: 0 };
  b.done = false;
  b.retryAt = new Date().toISOString(); // restarts the wait for the transcript
  save();
  processMeetings().catch(() => {});
  send(res, 200, { ok: true });
}

// --- share links -------------------------------------------------------------------
// The owner of a recorded meeting can share it with people outside the
// workspace (the meeting's participants): a link to
// apps.<domain>/notetaker-share.html#<token> that shows the video, summary
// and transcript, and nothing else. Off unless the owner turns it on; it
// expires (30 days unless they pick another length) and turning it off kills
// it at once, viewer sessions included. Optionally only invited addresses
// get in, with a one-time code sent to that address. Every open is logged on
// the meeting (who, when).
//
// Each share has a random id (sid, 72 bits); the link's token is the sid and
// an HMAC of it under STATE_SECRET (192 bits): state.json alone (or a
// backup of it) holds no working link, and a token is checked in constant
// time before anything is looked up. The token sits after the #, out of
// server logs and Referers. A new share gets a new sid: a link
// turned off never comes back.
const SHARE_DAYS = [7, 30, 90];
const SHARE_DEFAULT_DAYS = 30;
const SESSION_MS = 12 * 3600_000; // a viewer's session, at most until the link expires
const CODE_MS = 10 * 60_000;
const MAX_INVITED = 50;
const MAX_VIEWS_KEPT = 200;
const shareMac = (wsId, sid) => createHmac('sha256', STATE_SECRET).update(`notetaker-share|${wsId}|${sid}`).digest().subarray(0, 24);
const shareToken = (wsId, sid) => sid + b64u(shareMac(wsId, sid));
const shareUrl = (wsId, ws, sh) => `${ws.linkBase || ws.appsUrl}/notetaker-share.html#${shareToken(wsId, sh.sid)}`;
const liveShare = (b) => (b?.share && Date.parse(b.share.exp) > Date.now() && b.ended?.recorded && !deletedIds.has(b.id) ? b.share : null);

function shareBySid(wsId, sid) {
  for (const [k, list] of Object.entries(state.bots)) {
    if (!k.startsWith(wsId + '|')) continue;
    const b = list.find((x) => x.share?.sid === sid);
    if (b) return liveShare(b) ? b : null;
  }
  const r = /^[A-Za-z0-9_-]{12}$/.test(sid) ? store.bySid(sid) : null;
  if (!r || r.ws !== wsId || !liveShare(r.b)) return null;
  return revive(r);
}
// The meeting a link's token opens, or null.
function shareFromToken(wsId, token) {
  token = String(token || '');
  if (!/^[A-Za-z0-9_-]{44}$/.test(token)) return null;
  const sid = token.slice(0, 12);
  const mac = Buffer.from(token.slice(12), 'base64url');
  const want = shareMac(wsId, sid);
  if (mac.length !== want.length || !timingSafeEqual(mac, want)) return null;
  return shareBySid(wsId, sid);
}
// A viewer who got in (link, or link and code) gets a signed session for
// the page's later calls and the video. It names only the share, so turning
// the share off ends it.
const shareSession = (wsId, b) => sign({ t: 'share', ws: wsId, sid: b.share.sid, exp: Math.min(Date.now() + SESSION_MS, Date.parse(b.share.exp)) });
function fromSession(wsId, token) {
  const p = verify(token);
  if (p?.t !== 'share' || p.ws !== wsId || typeof p.sid !== 'string') return null;
  return shareBySid(wsId, p.sid);
}

// What the owner sees on the meeting page.
function shareInfo(wsId, ws, b) {
  const sh = liveShare(b);
  const views = (b.shareViews || []).slice(-100).reverse();
  if (!sh) return { on: false, expiredAt: b.share && b.ended?.recorded ? b.share.exp : null, views, days: SHARE_DAYS, defaultDays: SHARE_DEFAULT_DAYS };
  return { on: true, url: shareUrl(wsId, ws, sh), exp: sh.exp, since: sh.at, verify: sh.verify, emails: sh.emails, views, days: SHARE_DAYS, defaultDays: SHARE_DEFAULT_DAYS };
}

function cleanEmails(list) {
  const out = [...new Set((Array.isArray(list) ? list : []).map((x) => String(x).trim().toLowerCase()).filter(Boolean))];
  const bad = out.filter((x) => !EMAIL.test(x));
  if (bad.length) throw Object.assign(new Error(`Not an email address: ${bad.slice(0, 3).join(', ')}`), { status: 400 });
  if (out.length > MAX_INVITED) throw Object.assign(new Error(`At most ${MAX_INVITED} people.`), { status: 400 });
  return out;
}

// The owner turns sharing on, changes it, or turns it off.
async function setShare(c, id, req, res) {
  const b = ownBot(c, id);
  if (!b) return send(res, 404, { error: 'Only the person who sent the notetaker can share this meeting.' });
  const body = await readJson(req, 16 * 1024);
  if (body.on === false) {
    if (b.share) console.log('share off', c.id, id);
    delete b.share;
    save();
    return send(res, 200, shareInfo(c.id, c.ws, b));
  }
  if (!b.v || !b.ended?.recorded) return send(res, 409, { error: 'Only a recorded meeting can be shared.' });
  const live = liveShare(b);
  const days = body.days === undefined && live ? null : Number(body.days ?? SHARE_DEFAULT_DAYS);
  if (days !== null && !SHARE_DAYS.includes(days)) return send(res, 400, { error: 'Pick how long the link works.' });
  const verifyOn = body.verify === undefined ? Boolean(live?.verify) : Boolean(body.verify);
  const emails = body.emails === undefined ? (live?.emails || []) : cleanEmails(body.emails);
  if (verifyOn && !emails.length) return send(res, 400, { error: 'Add at least one email address, or let anyone with the link watch.' });
  const sh = live || { sid: b64u(randomBytes(9)), at: new Date().toISOString() };
  if (days !== null) sh.exp = new Date(Date.now() + days * 86400_000).toISOString();
  sh.verify = verifyOn;
  sh.emails = emails;
  b.share = sh;
  save();
  console.log(live ? 'share changed' : 'share on', c.id, id, sh.verify ? `${emails.length} invited` : 'anyone with the link', sh.exp);
  send(res, 200, shareInfo(c.id, c.ws, b));
}

// Rate limits for the public share calls, in memory: per visitor address
// (the workspace's Caddy passes it) and per share.
const hits = new Map();
function limited(key, max, windowMs) {
  const now = Date.now();
  let h = hits.get(key);
  if (!h || h.reset < now) { h = { n: 0, reset: now + windowMs }; hits.set(key, h); }
  return ++h.n > max;
}
const codes = new Map(); // `${sid}|${email}` -> { hash, exp, tries }
setInterval(() => {
  const now = Date.now();
  for (const [k, h] of hits) if (h.reset < now) hits.delete(k);
  for (const [k, x] of codes) if (x.exp < now) codes.delete(k);
}, 60_000).unref();

// A share call: the workspace's key, no person.
function shareCaller(req) {
  const id = String(req.headers['x-notetaker-workspace'] || '');
  const ws = workspaces[id];
  const key = String(req.headers['x-notetaker-key'] || '');
  if (!ws || !key || !sameHex(sha256(key), ws.keySha256)) return null;
  return { id, ws, ip: String(req.headers['x-viewer-ip'] || 'unknown').slice(0, 64) };
}

const company = (ws) => ws.smtp?.fromName || ws.botName || 'Notetaker';
function shareData(ws, b) {
  const m = loadMeeting(b.id) || {};
  return {
    title: meetingTitle(b), platformName: platformName[b.platform] || 'Meeting', when: b.joinAt || b.createdAt,
    by: b.by || null, from: company(ws), type: b.type || '', durationS: b.durationS || m.durationS || 0,
    thumb: Boolean(b.thumb), summary: m.summary || null, lines: m.lines || [], exp: b.share.exp,
  };
}
function logView(wsId, b, email) {
  b.shareViews = [...(b.shareViews || []), { at: new Date().toISOString(), email: email || null }].slice(-MAX_VIEWS_KEPT);
  save();
  console.log('share opened', wsId, b.id, email ? 'with a code' : 'with the link');
}
const GONE = 'This link doesn\'t work any more: it expired, or sharing was turned off. Ask the person who shared it for a new link.';
const SLOW = 'Too many tries. Wait a few minutes, then try again.';

async function shareRoute(s, what, url, req, res) {
  const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (req.method === 'POST' && (what === 'open' || what === 'code' || what === 'verify')) {
    const body = await readJson(req, 2048);
    if (limited(`${what}|${s.ip}`, what === 'open' ? 30 : 10, what === 'open' ? 60_000 : 10 * 60_000)) return send(res, 429, { error: SLOW });
    const b = shareFromToken(s.id, body.token);
    if (!b) {
      if (limited(`bad|${s.ip}`, 20, 10 * 60_000)) return send(res, 429, { error: SLOW });
      return send(res, 404, { error: GONE, gone: true });
    }
    const sh = b.share;
    if (what === 'open') {
      if (sh.verify) return send(res, 200, { verify: true, by: b.by || null, from: company(s.ws) });
      logView(s.id, b, null);
      return send(res, 200, { session: shareSession(s.id, b), meeting: shareData(s.ws, b) });
    }
    if (!sh.verify) return send(res, 409, { error: 'This link doesn\'t need a code. Reload the page.' });
    const email = String(body.email || '').trim().toLowerCase();
    if (!EMAIL.test(email)) return send(res, 400, { error: 'Type your email address.' });
    const key = `${sh.sid}|${email}`;
    if (what === 'code') {
      if (limited(`code|${sh.sid}`, 30, 3600_000) || limited(`code|${key}`, 3, 10 * 60_000)) return send(res, 429, { error: SLOW });
      // The same answer whether or not the address was invited.
      const answer = { ok: true, minutes: CODE_MS / 60_000 };
      if (!sh.emails.includes(email)) { console.log('share code not sent: not invited', s.id, b.id); return send(res, 200, answer); }
      if (!s.ws.smtp?.password) return send(res, 503, { error: 'Email isn\'t set up for this workspace, so no code can be sent. Ask the person who shared the link.' });
      const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
      codes.set(key, { hash: sha256(`${key}|${code}`), exp: Date.now() + CODE_MS, tries: 0 });
      try {
        await smtpSend(s.ws.smtp, {
          fromName: company(s.ws), to: email,
          subject: `${code} is your code to watch "${meetingTitle(b).slice(0, 80)}"`,
          text: `Your code: ${code}\n\n${b.by || 'Someone'} shared a meeting recording with you. Type this code on the page where you asked for it. It works for ${CODE_MS / 60_000} minutes.\n\nIf you didn't ask for it, ignore this email.\n`,
        });
      } catch (e) {
        codes.delete(key);
        console.error('share code mail failed', s.id, b.id, e.message);
        return send(res, 502, { error: 'The code couldn\'t be sent. Try again in a minute.' });
      }
      console.log('share code sent', s.id, b.id);
      return send(res, 200, answer);
    }
    // verify
    const x = codes.get(key);
    const code = String(body.code || '').replace(/\D/g, '');
    if (!x || x.exp < Date.now() || ++x.tries > 5 || !sameHex(sha256(`${key}|${code}`), x.hash)) {
      if (x && x.tries > 5) codes.delete(key);
      return send(res, 400, { error: 'That code isn\'t right, or it has expired. Check the email, or ask for a new code.' });
    }
    codes.delete(key);
    logView(s.id, b, email);
    return send(res, 200, { session: shareSession(s.id, b), meeting: shareData(s.ws, b) });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 404, 'Not found');
  const b = fromSession(s.id, bearer || url.searchParams.get('s'));
  if (!b) return send(res, 401, { error: GONE, gone: true });
  if (what === 'meeting') return send(res, 200, { meeting: shareData(s.ws, b) });
  if (what === 'video') return streamRecording(s.ws, b, req, res, true);
  if (what === 'thumb') {
    let img;
    try { img = b.thumb && readFileSync(thumbPath(b.id)); } catch { /* none */ }
    if (!img) return send(res, 404, 'No thumbnail');
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': img.length, 'Cache-Control': 'private, no-store' });
    return res.end(img);
  }
  send(res, 404, 'Not found');
}

// Inline styles are allowed by their hash only (CSP), never 'unsafe-inline'.
const cssHash = (css) => `sha256-${createHash('sha256').update(css).digest('base64')}`;
const CALLBACK_CSS = 'body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;color:#111827}h1{font-size:1.4rem}a{color:#2563eb}';

// Zoom sends the person here after "Allow" (or "Decline").
async function zoomCallback(url, res) {
  let p = verify(url.searchParams.get('state'));
  if (p?.t) p = null; // a share link's viewer session, not a Zoom state
  const ws = p && workspaces[p.ws];
  const back = ws ? `${ws.appsUrl}/notetaker.html` : '';
  const page = (title, msg, ok) => send(res, ok ? 200 : 400, `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<style>${CALLBACK_CSS}</style>
<h1>${ok ? '✓ ' : ''}${title}</h1><p>${msg}</p>${back ? `<p><a href="${back}">Back to the Notetaker page</a></p>` : ''}`,
    { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': `default-src 'none'; style-src '${cssHash(CALLBACK_CSS)}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`, 'Referrer-Policy': 'no-referrer' });

  if (!p || !ws) return page('That link has expired', 'Go back to the Notetaker page and click <b>Connect Zoom</b> again.', false);
  if (url.searchParams.get('error')) return page('Zoom was not connected', 'You chose not to allow the notetaker. You can connect any time from the Notetaker page.', false);
  const code = url.searchParams.get('code') || '';
  if (!/^[A-Za-z0-9_.-]{10,400}$/.test(code)) return page('Zoom was not connected', 'Zoom did not send a valid answer. Please try again.', false);

  const r = await attendee(ws, 'POST', '/api/v1/zoom_oauth_connections', {
    authorization_code: code,
    redirect_uri: REDIRECT_URI,
    is_onbehalf_token_supported: true,
    is_local_recording_token_supported: false,
    metadata: { workspace: p.ws, email: p.email },
  }).catch((e) => ({ ok: false, status: 0, data: { error: e.message } }));
  if (!r.ok) {
    console.error('zoom connect failed', p.ws, r.status, JSON.stringify(r.data).slice(0, 300));
    const dup = /already|exist|unique/i.test(JSON.stringify(r.data || ''));
    return page('Zoom was not connected', dup
      ? 'This Zoom account is already connected for someone else in this workspace. Ask your admin.'
      : 'Something went wrong on our side. Please try again in a minute; if it keeps failing, tell your admin.', false);
  }
  // Replace any older connection this person had.
  const k = personKey(p.ws, p.email);
  const old = state.connections[k];
  if (old?.connectionId && old.connectionId !== r.data.id) {
    attendee(ws, 'DELETE', `/api/v1/zoom_oauth_connections/${encodeURIComponent(old.connectionId)}`).catch(() => {});
  }
  state.connections[k] = { connectionId: r.data.id, zoomUserId: r.data.user_id, clientId: zoomClientIdOf(ws), connectedAt: new Date().toISOString() };
  save();
  page('Zoom is connected', 'You can close this tab. From now on the notetaker can join your Zoom meetings when you send it.', true);
}

// Public pages Zoom app listings link to, per workspace:
// /<workspace>/privacy|terms|support|docs from pages/<workspace>-<name>.html
// (the Notetaker's app), and /<workspace>/booking/<name> from
// pages/<workspace>-booking-<name>.html (a Zoom app of Booking's own, Cal.com).
// Not for search engines: X-Robots-Tag keeps them out of the index.
function publicPage(wsId, app, name, res) {
  const file = `${APP_DIR}/pages/${wsId}-${app ? `${app}-` : ''}${name}.html`;
  if (!existsSync(file)) return send(res, 404, 'Not found');
  let css = '';
  try { css = readFileSync(`${APP_DIR}/pages/style.css`, 'utf8'); } catch { /* unstyled */ }
  send(res, 200, readFileSync(file, 'utf8').replace('<!--STYLE-->', `<style>${css}</style>`), {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'public, max-age=300',
    'Content-Security-Policy': `default-src 'none'; style-src '${cssHash(css)}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow',
  });
}

// On start: every item into the store with its transcript, and each call's
// score from its scorecard.
{
  let scored = 0, texts = 0;
  for (const list of Object.values(state.bots)) {
    for (const b of list) {
      if (!isCall(b) || Number.isFinite(b.score)) continue;
      const sc = loadMeeting(b.id)?.scorecard;
      if (sc) { b.score = sc.overall; scored++; }
    }
  }
  syncStore();
  for (const list of Object.values(state.bots)) {
    for (const b of list) {
      if (!b.v || store.hasText(b.id)) continue;
      const m = loadMeeting(b.id);
      if (m?.lines?.length && store.setText(b.id, m.lines)) texts++;
    }
  }
  if (scored) save();
  console.log('store:', store.count(), 'items;', texts, 'transcripts indexed;', scored, 'scores copied');
}
setTimeout(() => { try { expireCalls(); } catch (e) { console.error('call expiry', e.message); } }, 60_000).unref();

createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const path = url.pathname;
  try {
    if (path === '/healthz') return send(res, 200, 'ok');
    if (path === '/zoom/callback' && req.method === 'GET') return await zoomCallback(url, res);
    const pg = path.match(/^\/([a-z0-9][a-z0-9-]{0,30})\/(?:(booking)\/)?(privacy|terms|support|docs)$/);
    if (pg && (req.method === 'GET' || req.method === 'HEAD')) return publicPage(pg[1], pg[2], pg[3], res);
    const hook = path.match(/^\/calcom\/([a-z0-9][a-z0-9-]{0,30})$/);
    if (hook && req.method === 'POST') return await calcomHook(hook[1], req, res);
    // Share links: before the person check (there is no person).
    const sr = path.match(/^\/gw\/share\/(open|code|verify|meeting|video|thumb)$/);
    if (sr) {
      const s = shareCaller(req);
      if (!s) return send(res, 403, { error: 'Forbidden' });
      return await shareRoute(s, sr[1], url, req, res);
    }
    if (path.startsWith('/gw/')) {
      const c = caller(req);
      if (!c) return send(res, 403, { error: 'Forbidden' });
      seen(c);
      // The launcher calls this on start, so access changes on People reach
      // the gateway even for people who never open the Notetaker page.
      if (path === '/gw/ping') return send(res, 204, '');
      // Meetings filed on a CRM contact open for everyone with CRM access,
      // with or without the Notetaker (ownBot/sharedBot decide). Phone users
      // open their own calls.
      if (path === '/gw/phone' && req.method === 'GET') return phoneLine(c, res);
      if (path === '/gw/phone/playbook' && (req.method === 'GET' || req.method === 'POST') && hasPhone(c)) return await playbook(c, req, res);
      if (path === '/gw/phone/guide' && req.method === 'GET' && hasPhone(c)) return guide(c, res);
      if (path === '/gw/phone/context' && req.method === 'GET' && hasPhone(c)) return await phoneContext(c, url, res);
      if (path === '/gw/conversations' && req.method === 'GET') return conversations(c, url, res);
      const view = req.method === 'GET' && (new RegExp(`^/gw/bots/${ID_RE}(/recording|/video|/thumb)?$`).test(path) || path === '/gw/meetings');
      const callOwn = hasPhone(c) && new RegExp(`^/gw/bots/call_[a-z0-9_-]+/(retry|delete|share|hide)$`).test(path) && req.method === 'POST';
      if (!hasNotetaker(c) && !view && !callOwn) {
        return send(res, 403, { error: 'You don\'t have the Notetaker yet. Ask your workspace admin to add it for you on the People page.' });
      }
      if (path === '/gw/me' && req.method === 'GET') return await me(c, res);
      if (path === '/gw/auto' && req.method === 'POST') return await setAuto(c, req, res);
      if (path === '/gw/zoom/connect' && req.method === 'POST') return zoomConnect(c, res);
      if (path === '/gw/zoom/disconnect' && req.method === 'POST') return await zoomDisconnect(c, res);
      if (path === '/gw/bots' && req.method === 'POST') return await sendBot(c, req, res);
      if (path === '/gw/crm/search' && req.method === 'GET') return await crmSearch(c, url, res);
      if (path === '/gw/meetings' && req.method === 'GET') return meetings(c, url, res);
      const m = path.match(new RegExp(`^/gw/bots/(${ID_RE})(?:/(leave|recording|video|thumb|send|retry|delete|share|hide))?$`));
      if (m && !m[2] && req.method === 'GET') return await meeting(c, m[1], res);
      if (m?.[2] === 'leave' && req.method === 'POST') return await leaveBot(c, m[1], res);
      if (m?.[2] === 'recording' && req.method === 'GET') return await recording(c, m[1], req, res, false);
      if (m?.[2] === 'video' && req.method === 'GET') return await recording(c, m[1], req, res, true);
      if (m?.[2] === 'thumb' && req.method === 'GET') return thumb(c, m[1], res);
      if (m?.[2] === 'send' && req.method === 'POST') return await sendRecap(c, m[1], req, res);
      if (m?.[2] === 'retry' && req.method === 'POST') return retry(c, m[1], res);
      if (m?.[2] === 'delete' && req.method === 'POST') return await deleteMeeting(c, m[1], req, res);
      if (m?.[2] === 'share' && req.method === 'POST') return await setShare(c, m[1], req, res);
      if (m?.[2] === 'hide' && req.method === 'POST') return await setHidden(c, m[1], req, res);
    }
    send(res, 404, 'Not found');
  } catch (e) {
    console.error(req.method, path, e.message);
    if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : 'Server error' });
    else res.destroy();
  }
}).listen(PORT, () => console.log(`notetaker gateway on :${PORT} for ${HOST} (${Object.keys(workspaces).length} workspaces)`));

// --- transcription (internal port) ----------------------------------------------
// Attendee's "custom_async" transcription posts each stretch of one speaker's
// audio here (an MP3 in the form field "audio", plus the token), from its
// worker on the notetaker network; this port isn't published or routed by
// the front door. Each clip goes to Whisper (whisper.cpp) one at a time, and
// the answer comes back in the shape Attendee expects. Audio never leaves the server.
let whisperQueue = Promise.resolve();
const oneAtATime = (fn) => {
  const p = whisperQueue.then(fn, fn);
  whisperQueue = p.catch(() => {});
  return p;
};

async function whisper(audio, name = 'audio.mp3', timeoutMs = 15 * 60_000) {
  const fd = new FormData();
  fd.set('file', audio, name);
  fd.set('response_format', 'verbose_json');
  fd.set('language', LANGUAGE || 'auto');
  const r = await fetch(`${WHISPER_URL}/v1/audio/transcriptions`, {
    method: 'POST', body: fd,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw Object.assign(new Error(`whisper ${r.status}: ${(await r.text()).slice(0, 200)}`), { status: r.status });
  const d = await r.json();
  if (d.error) throw Object.assign(new Error(`whisper: ${String(d.error).slice(0, 200)}`), { status: 503 });
  return fromWhisper(d);
}

// whisper.cpp's answer → Attendee's { full_transcript, utterances: [{ words }] }.
// Its "words" are tokens, inside each segment: a token with no leading space
// continues the word before (" Note" "book" "'s" ","), so glue those. Each
// word keeps its own leading space ("note", "-taker"), as buildLines expects.
function fromWhisper(d) {
  const segments = Array.isArray(d.segments) ? d.segments : [];
  // Drop what Whisper "hears" in noise: segments it thinks hold no speech
  // and that it is unsure of anyway.
  const noise = segments.filter((sg) => sg.no_speech_prob > 0.6 && sg.avg_logprob < -1);
  const words = [];
  let cur = null;
  for (const sg of segments) {
    if (noise.includes(sg)) { cur = null; continue; }
    for (const t of Array.isArray(sg.words) ? sg.words : []) {
      const piece = String(t.word ?? '');
      const start = Number(t.start) || 0, end = Number(t.end) || start;
      if (!piece) continue;
      if (cur && !/^\s/.test(piece)) { cur.word += piece; cur.end = Math.max(cur.end, end); continue; }
      cur = { word: piece, start, end };
      words.push(cur);
    }
  }
  // Non-speech markers ([BLANK_AUDIO], [Silence], (laughs)) aren't words.
  const marker = /^\s*[[(][^\])]*[\])]\s*$/;
  const kept = words.filter((w) => w.word.trim() && !marker.test(w.word));
  // Without word timings, fall back to its text.
  const text = words.length || noise.length ? kept.map((w) => w.word).join('').trim()
    : String(d.text || '').split('\n').filter((l) => !marker.test(l)).join(' ').replace(/\s+/g, ' ').trim();
  return { full_transcript: text, utterances: [{ words: kept }] };
}

createServer(async (req, res) => {
  try {
    if (new URL(req.url, 'http://x').pathname !== '/transcribe' || req.method !== 'POST') return send(res, 404, 'Not found');
    if (Number(req.headers['content-length'] || 0) > 64 * 1024 * 1024) return send(res, 413, 'Too large');
    const form = await new Request('http://x/', { method: 'POST', headers: { 'content-type': String(req.headers['content-type'] || '') }, body: Readable.toWeb(req), duplex: 'half' }).formData();
    const token = String(form.get('token') || '');
    if (token.length !== TRANSCRIBE_TOKEN.length || !timingSafeEqual(Buffer.from(token), Buffer.from(TRANSCRIBE_TOKEN))) return send(res, 401, 'Bad token');
    const audio = form.get('audio');
    if (!audio || typeof audio === 'string') return send(res, 400, 'No audio');
    const started = Date.now();
    const transcription = await oneAtATime(() => whisper(audio));
    console.log('transcribed', `${Math.round(audio.size / 1024)} KB`, `in ${Math.round((Date.now() - started) / 100) / 10} s`, `${transcription.utterances[0].words.length} words`);
    send(res, 200, { status: 'done', result: { transcription } });
  } catch (e) {
    console.error('transcribe', e.message);
    // Attendee retries 429 and 5xx answers a few times.
    if (!res.headersSent) send(res, e.status === 429 ? 429 : 503, 'Transcription failed');
  }
}).listen(TRANSCRIBE_PORT, () => console.log(`transcription for Attendee on :${TRANSCRIBE_PORT} (${WHISPER_MODEL}${LANGUAGE ? `, ${LANGUAGE}` : ''})`));
