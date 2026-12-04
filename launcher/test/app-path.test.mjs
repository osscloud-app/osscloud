// appPath (launcher/app.js): which page of an app the launcher's address may
// name. app.js runs only in a browser, so the function is read from it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const start = src.indexOf('function appPath');
const fn = src.slice(start, src.indexOf('\n}\n', start) + 2);
globalThis.location = { href: 'https://apps.acme.example/', origin: 'https://apps.acme.example' };
const appPath = new Function(`${fn}; return appPath;`)();

const people = { href: '/people.html' };
const crm = { href: 'https://crm.acme.example/' };

test("the launcher's own pages take only a tab name on their own page", () => {
  assert.equal(appPath(people, '/people.html#branding'), '/people.html#branding');
  for (const p of ['/people.html', '/people.html?x=1#branding', '/notetaker.html#branding',
    '/people.html#Brand<x>', '/people.html#a/b', '//evil.example/people.html#branding']) {
    assert.equal(appPath(people, p), '', p);
  }
});

test('other apps take a page on their own host', () => {
  assert.equal(appPath(crm, '/objects/people'), '/objects/people');
  assert.equal(appPath(crm, '/'), '');
  assert.equal(appPath(crm, '//evil.example/x'), '');
});

test('the Notetaker takes its meeting and settings pages', () => {
  const nt = { href: '/notetaker.html' };
  assert.equal(appPath(nt, '/notetaker-meeting.html?id=bot_AbCdEf123456'), '/notetaker-meeting.html?id=bot_AbCdEf123456');
  assert.equal(appPath(nt, '/notetaker-meeting.html?id=bot_AbCdEf123456&t=95'), '/notetaker-meeting.html?id=bot_AbCdEf123456&t=95');
  assert.equal(appPath(nt, '/notetaker-settings.html'), '/notetaker-settings.html');
  for (const p of ['/notetaker.html', '/notetaker.html#deleted', '/notetaker-meeting.html', '/notetaker-meeting.html?id=x',
    '/notetaker-meeting.html?id=bot_AbCdEf123456&t=95&x=1', '/notetaker-meeting.html?id=bot_AbCdEf123456#a',
    '/notetaker-share.html', '/people.html#branding', '//evil.example/notetaker-settings.html']) {
    assert.equal(appPath(nt, p), '', p);
  }
  // Other launcher pages still take only their tab.
  assert.equal(appPath(people, '/notetaker-settings.html'), '');
});

test('the Conversations page keeps its tab and table settings, and opens calls', () => {
  const nt = { href: '/notetaker.html' };
  const ph = { href: '/phone.html' };
  assert.equal(appPath(nt, '/notetaker.html?tab=calls&page=2&sort=score&dir=asc'), '/notetaker.html?tab=calls&page=2&sort=score&dir=asc');
  assert.equal(appPath(ph, '/phone.html?tab=calls&q=late%20invoice&view=missed'), '/phone.html?tab=calls&q=late%20invoice&view=missed');
  assert.equal(appPath(ph, '/notetaker-meeting.html?id=call_acme_20261130201500_17960000001&t=12'), '/notetaker-meeting.html?id=call_acme_20261130201500_17960000001&t=12');
  assert.equal(appPath(nt, '/notetaker-meeting.html?id=call_acme_20261130201500_17960000001'), '/notetaker-meeting.html?id=call_acme_20261130201500_17960000001');
  for (const p of [`/phone.html?tab=${'a'.repeat(400)}`, '/phone.html?tab=calls#a', '/notetaker.html?a=b c', '/notetaker-meeting.html?id=call_ACME_1_2',
    '/people.html?tab=calls', '/phone.html']) {
    assert.equal(appPath(ph, p), '', p);
  }
  assert.equal(appPath(nt, '/phone.html?tab=calls'), '', 'another tile\'s page');
});
