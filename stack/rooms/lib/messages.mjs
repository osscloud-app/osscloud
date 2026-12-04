// Chat posts and CRM note and task bodies that carry text from customers.
// Every argument is plain text and is escaped here: mmEscape for Chat,
// mdEscape for the CRM. Links and wording added here stay as written.

import { mmEscape } from './chat.mjs';
import { mdEscape } from './crm.mjs';

const firstName = (name) => String(name || '').split(/\s+/)[0];

// The joint plan: `change` is plain text such as 'added "Kick-off call"'.
export const planPost = (name, change) => `**${mmEscape(name)}** ${mmEscape(change)} on the joint plan.`;

// A customer wrote in a closed room.
export const latePost = (mention, name, url) => `${mention ? `${mention} ` : ''}${mmEscape(name)} wrote after the room closed. Replies here reach them in the room and by email. To open the room again: \`/room reopen\` here, or ${url}`;
export const lateTask = (text, url) => `${text ? `"${mdEscape(String(text).slice(0, 500))}"\n\n` : ''}[The room](${url})`;

export const firstOpenNote = (name, email, title, url) => `${mdEscape(name)}${email ? ` (${mdEscape(email)})` : ''} opened [${mdEscape(title)}](${url}) for the first time.\n\n_Deal rooms_`;

// Colleagues: added straight away, or asked for.
export const invitedPost = (by, name, email) => `**${mmEscape(by)}** added ${mmEscape(name)} (${mmEscape(email)}) to the room; they got the room link by email.`;
export const invitedNote = (by, name, email, title, url) => `${mdEscape(by)} added ${mdEscape(name)} (${mdEscape(email)}) to [${mdEscape(title)}](${url}).\n\n_Deal rooms_`;
export const accessAskPost = (email, url) => `**${mmEscape(email)}** opened the room link and isn't on its People list. Approve or decline under People: ${url}`;
export const inviteAskPost = (by, name, email, url) => `**${mmEscape(by)}** asks to add ${mmEscape(name)} (${mmEscape(email)}) to the room. Approve or decline under People: ${url}`;

export const supportPost = (name, text) => `**${mmEscape(name)}** asked support, in the help desk: "${mmEscape(String(text).slice(0, 300))}"`;

// `names`: the people with links; `note`: the team's own note for the version.
export const publishedNote = (title, url, names, note, moved, who) => `[${mdEscape(title)}](${url}) is live for ${mdEscape(names)}.${note ? `\n\nWhat changed: ${note}` : ''}${moved ? `\n\nStage: ${moved.from} → ${moved.to}.` : ''}\n\n_${mdEscape(who)}, from Deal rooms_`;

// Accept and sign. `summary` is the option, add-ons and total.
export const acceptingNote = (signer, summary, title, url, quote) => `${mdEscape(signer)} chose ${mdEscape(summary)} in [${mdEscape(title)}](${url}) and opened the agreement to sign. Quote ${mdEscape(quote)} is in Invoices.\n\n_Deal rooms_`;
export const acceptingPost = (signer, summary, counter = []) => `**${mmEscape(signer)} is accepting:** ${mmEscape(summary)}. Waiting for the signature.${counter.length ? `\n${counter.map((c) => `${mmEscape(c.name)} countersigns here: ${c.url}`).join('\n')}` : ''}`;
// `waiting`: [{ name, url }] still to sign; `mention`: "@owner" or ''.
export const countersignPost = (by, waiting, mention = '') => `**${mmEscape(by)} signed.**${mention ? ` ${mention}:` : ''} waiting for the countersignature.\n${waiting.map((c) => `${mmEscape(c.name)} countersigns here: ${c.url}`).join('\n')}`;
export const signedNote = (by, jobTitle, title, url, summary, quote, moved) => `${mdEscape(by)}${jobTitle ? ` (${mdEscape(jobTitle)})` : ''} signed the agreement form in [${mdEscape(title)}](${url}): ${mdEscape(summary)}. Quote ${mdEscape(quote)} is approved in Invoices.${moved ? `\n\nStage: ${moved.from} → ${moved.to}.` : ''}\n\n_Deal rooms_`;
export const signedPost = (by, summary) => `**Signed.** ${mmEscape(by)} accepted ${mmEscape(summary)}.`;
// Plain text: chat.say escapes it for Chat.
// `invoice`: the invoice made at signing ({ number }), if any.
export const thanks = (by, invoice = null) => `Thank you, ${firstName(by)}: your agreement is signed. ${invoice ? `Your invoice ${invoice.number} is on the Payment tab, where you can pay it.` : 'We\'ll be in touch about the next step.'}`;
export const declinedNote = (by, title, url) => `${mdEscape(by)} declined the agreement in [${mdEscape(title)}](${url}).\n\n_Deal rooms_`;
export const declinedPost = (by) => `**${mmEscape(by)} declined to sign** the agreement.`;
// The proposal email, sent or opened in the seller's email app, on the deal.
export const proposalNote = (by, via, names, subject, body, title, url) => `${mdEscape(by)} ${via === 'email app' ? 'opened the proposal email in their email app for' : 'sent the proposal email to'} ${mdEscape(names)}: **${mdEscape(subject)}**\n\n${body.split('\n').map((l) => `> ${mdEscape(l)}`).join('\n')}\n\nRoom: [${mdEscape(title)}](${url})\n\n_Deal rooms_`;
