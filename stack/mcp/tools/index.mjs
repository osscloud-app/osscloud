// Every tool, and which of them one person sees. A tool shows only if its
// app is set up here (has a credential) and the person may use that app
// (their app-<app> groups, or app-<group> when a tool names a group);
// `admin` tools also need app-<app>-admin, and
// `needs` tools a part of the app's client (e.g. social's `images`).
// Calls are checked again the same way, so a hidden tool can't be called.

import crm from './crm.mjs';
import helpdesk from './helpdesk.mjs';
import booking from './booking.mjs';
import invoice from './invoice.mjs';
import sign from './sign.mjs';
import projects from './projects.mjs';
import chat from './chat.mjs';
import marketing from './marketing.mjs';
import status from './status.mjs';
import automations from './automations.mjs';
import people from './people.mjs';
import social from './social.mjs';
import tables from './tables.mjs';
import notetaker from './notetaker.mjs';
import lookup from './lookup.mjs';
import rooms from './rooms.mjs';
import sales from './sales.mjs';
import links from './links.mjs';

export const TOOLS = [...lookup, ...crm, ...helpdesk, ...booking, ...invoice, ...sign, ...projects, ...chat, ...marketing, ...status, ...automations, ...people, ...social, ...tables, ...notetaker, ...rooms, ...sales, ...links];

const LOOKUP_APPS = ['crm', 'helpdesk', 'invoice', 'marketing', 'booking', 'sign'];

export function visible(can, apps, tools = TOOLS) {
  return tools.filter((t) => {
    if (t.app === '*') return LOOKUP_APPS.some((a) => apps[a] && can.member(a));
    if (!apps[t.app] || !can.member(t.group || t.app)) return false;
    if (t.needs && !apps[t.app][t.needs]) return false;
    return !t.admin || can.admin(t.app);
  });
}
