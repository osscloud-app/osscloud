// framesLoseCookies, siteOf and opensInTab (launcher/app.js): which apps open
// in their own tab instead of the launcher's frame (older WebKit only).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const piece = (head, end = '\n}\n') => {
  const start = src.indexOf(head);
  assert.ok(start >= 0, head);
  return src.slice(start, src.indexOf(end, start) + end.length);
};
globalThis.navigator ??= { userAgent: '', maxTouchPoints: 0 };
const { framesLoseCookies, opensInTab } = new Function(`
  ${piece('function framesLoseCookies')}
  ${piece('const siteOf', ';\n')}
  ${piece('function opensInTab')}
  return { framesLoseCookies, opensInTab };
`)();

const UA = {
  iphone182: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1',
  iphoneChrome261: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/140.0.0.0 Mobile/15E148 Safari/604.1',
  iphone262: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.2 Mobile/15E148 Safari/604.1',
  iphoneChrome272: 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_2_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/158.0.8127.35 Mobile/15E148 Safari/604.1',
  ipadDesktop18: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15',
  macSafari18: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Safari/605.1.15',
  macSafari262: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.2 Safari/605.1.15',
  macSafari27: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Safari/605.1.15',
  macChrome: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  macEdge: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
  macFirefox: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0',
  android: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
};

test('iPhone, iPad and Safari below 26.2', () => {
  assert.equal(framesLoseCookies(UA.iphone182, 5), true);
  assert.equal(framesLoseCookies(UA.iphoneChrome261, 5), true);
  assert.equal(framesLoseCookies(UA.ipadDesktop18, 5), true);
  assert.equal(framesLoseCookies(UA.macSafari18, 0), true);
});

test('not iPhone or Safari from 26.2, nor other browsers', () => {
  for (const k of ['iphone262', 'iphoneChrome272', 'macSafari262', 'macSafari27', 'macChrome', 'macEdge', 'macFirefox', 'android']) {
    assert.equal(framesLoseCookies(UA[k], k.startsWith('iphone') ? 5 : 0), false, k);
  }
});

const here = 'https://apps.acme.example.com/';
test('apps on another site open in a tab on those browsers', () => {
  assert.equal(opensInTab({ href: 'https://support.acme.example/inboxes/assigned' }, here, true), true);
  assert.equal(opensInTab({ href: 'https://book.globex.example/event-types' }, here, true), true);
});

test('apps on the same site, and the launcher pages, stay in the frame', () => {
  assert.equal(opensInTab({ href: 'https://crm.acme.example.com/' }, here, true), false);
  assert.equal(opensInTab({ href: 'https://chat.acme.example.com/acme' }, here, true), false);
  assert.equal(opensInTab({ href: 'https://notes.example.com/' }, here, true), false);
  assert.equal(opensInTab({ href: '/people.html' }, here, true), false);
});

test('other browsers keep every app in the frame', () => {
  assert.equal(opensInTab({ href: 'https://support.acme.example/' }, here, false), false);
});
