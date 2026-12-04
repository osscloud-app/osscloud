// The room store, page checks, templates and the customer's page.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeStore, fileLabel } from '../lib/store.mjs';
import { cleanPage, BLOCKS, renderBlock, renderTop, renderBar, contextFor, inlineFields, withMarks, MARK, designCss } from '../lib/blocks.mjs';
import { BUILT_IN } from '../lib/templates.mjs';
import { embedSrc } from '../lib/embeds.mjs';
import { roomPage } from '../lib/render.mjs';
import { roomCss } from '../lib/blocks.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rooms-'));
const OWNER = { email: 'Dana@Acme.example', name: 'Dana Reyes' };
const page = (headline, more = []) => ({ root: { props: { contact_name: 'Dana Reyes' } }, content: [{ type: 'hero', props: { id: 'hero-1', headline } }, ...more] });

test('page checks clean values, keep only known blocks and fields, and name what is wrong', () => {
  const p = cleanPage({
    root: { props: { booking_url: 'https://cal.example/dana', nope: 1 } },
    content: [
      { type: 'hero', props: { id: 'h1', headline: '  A rollout plan  ', side: 'video', video: 'gone', extra: 'x' } },
      { type: 'price', props: { lines: [{ item: 'Licences', amount: '4,800', x: 1 }, {}], total: '4,800', valid_until: '2027-01-31' } },
    ],
  }, []);
  assert.equal(p.content[0].props.headline, 'A rollout plan');
  assert.equal(p.content[0].props.video, undefined, 'a file that is not in the room is dropped');
  assert.equal(p.content[0].props.extra, undefined);
  assert.match(p.content[1].props.id, /^price-/);
  assert.deepEqual(p.content[1].props.lines, [{ item: 'Licences', amount: '4,800' }]);
  assert.equal(p.root.props.nope, undefined);
  assert.throws(() => cleanPage({ content: [{ type: 'nope' }] }), /no "nope" block/);
  assert.throws(() => cleanPage({ content: [{ type: 'price', props: { valid_until: '31/01/2027' } }] }), /Valid until.*YYYY-MM-DD/);
  assert.throws(() => cleanPage({ root: { props: { booking_url: 'javascript:alert(1)' } }, content: [] }), /https:\/\//);
  assert.throws(() => cleanPage({ content: [{ type: 'hero', props: { style: 'neon' } }] }), /one of dark, light, accent/);
  const dup = cleanPage({ content: [{ type: 'text', props: { id: 'same' } }, { type: 'text', props: { id: 'same' } }] });
  assert.notEqual(dup.content[0].props.id, dup.content[1].props.id);
});

test('every block renders with its fields empty, and every built-in template is a valid page', () => {
  const ctx = contextFor({ root: { props: {} } }, { seller: 'Acme', company: 'Globex', url: () => '#' });
  for (const type of Object.keys(BLOCKS)) assert.equal(typeof renderBlock({ type, props: { id: 'x' } }, ctx), 'string');
  const s = makeStore({ dir: tmp() });
  for (const t of BUILT_IN) {
    const r = s.create({ title: t.name, company: 'Globex', owner: OWNER, template: t.id }, 'a');
    assert.equal(r.page.content.length, t.blocks.length, t.id);
    assert.ok(!JSON.stringify(r.page).includes('{company}'), `${t.id}: {company} filled in`);
    assert.equal(r.page.root.props.contact_email, 'dana@acme.example');
  }
});

test('every text field the editor edits in place shows as page text, never inside a tag', () => {
  const ctx = contextFor({ root: { props: { contact_name: 'Dana Reyes', contact_email: 'dana@acme.example', booking_url: 'https://cal.example/d' } } }, { seller: 'Acme', company: 'Globex', title: 'T', url: () => '#', editing: true });
  for (const [type, b] of Object.entries(BLOCKS)) {
    const props = { id: 'x' };
    for (const [k, f] of Object.entries(b.fields)) {
      if (f.type === 'text' || f.type === 'textarea') props[k] = 'Some text';
      if (f.type === 'list') props[k] = [Object.fromEntries(Object.entries(f.item).map(([sk]) => [sk, 'Item text']))];
      if (f.type === 'select') props[k] = f.default || f.options[0][0];
      if (f.type === 'url') props[k] = 'https://example.com/x';
      if (f.type === 'embed') props[k] = 'https://youtu.be/dQw4w9WgXcQ';
    }
    const fields = inlineFields(type, props, ctx);
    const html = renderBlock({ type, props: withMarks(props, fields) }, ctx);
    for (const { path } of fields) {
      const mark = MARK[0] + path + MARK[1];
      if (!b.fields[path] || !b.fields[path].auto) assert.ok(html.includes(mark), `${type}.${path} is shown`);
      assert.ok(!new RegExp(`<[^>]*${mark.replace(/[[\].]/g, '\\$&')}`).test(html), `${type}.${path} is not inside a tag`);
    }
  }
});

test('button and label text shows its automatic wording until it is changed', () => {
  const page = { root: { props: { contact_name: 'Dana Reyes', contact_email: 'dana@acme.example', bar_total: '$900', nav_price: 'Cost' } }, content: [{ type: 'price', props: { id: 'p' } }] };
  const ctx = contextFor(page, { seller: 'Acme', company: 'Globex', url: () => '#' });
  const auto = renderBlock({ type: 'price', props: { id: 'p', total: '$900' } }, ctx);
  assert.ok(auto.includes('>Email Dana</a>') && auto.includes('To go ahead, tell Dana.'));
  const typed = renderBlock({ type: 'price', props: { id: 'p', email_text: 'Say yes', go_text: 'Ready?' } }, ctx);
  assert.ok(typed.includes('>Say yes</a>') && typed.includes('Ready?') && !typed.includes('Email Dana'));
  assert.ok(renderTop(page, ctx).includes('>Cost</a>'));
  assert.ok(renderBar(page, ctx).includes('>Total</span>'));
  assert.equal(inlineFields('hero', { button: 'price' }, ctx).find((f) => f.path === 'button_text').value, 'See the price');
});

test('layout blocks nest, slots take only allowed blocks, rich text is cleaned, and the customer page has no editing prompts', () => {
  const page = cleanPage({ content: [{ type: 'section', props: { content: [
    { type: 'row', props: { layout: '1-2', col1: [{ type: 'heading', props: { text: 'Hi' } }], col2: [{ type: 'rich_text', props: { body: '<p onclick="x">Hi <b>there</b><script>alert(1)</script><a href="javascript:alert(1)">bad</a> <a href="https://example.com">ok</a><img src=x onerror=alert(1)></p>' } }] } },
    { type: 'image', props: {} }, { type: 'button', props: { text: 'Go', to: 'url' } },
  ] } }] });
  const body = page.content[0].props.content[0].props.col2[0].props.body;
  assert.equal(body, '<p>Hi <b>there</b><a>bad</a> <a href="https://example.com" target="_blank" rel="noopener">ok</a></p>');
  assert.throws(() => cleanPage({ content: [{ type: 'row', props: { col1: [{ type: 'section', props: {} }] } }] }), /can't go here/);
  assert.throws(() => cleanPage({ content: [{ type: 'section', props: { content: [{ type: 'section', props: {} }] } }] }), /can't go here/);
  const ctx = contextFor(page, { seller: 'Acme', company: 'Globex', url: () => '#' });
  const html = renderBlock(page.content[0], ctx);
  assert.ok(html.includes('cols-row l-1-2') && html.includes('<b>there</b>'));
  assert.ok(!html.includes('Drop an image') && !html.includes('Go</'), 'no empty image spot or dead button for the customer');
  assert.equal((html.match(/data-section=/g) || []).length, 1, 'only the top block is tracked');
  const editing = renderBlock(page.content[0], { ...ctx, editing: true });
  assert.ok(editing.includes('Drop an image here') && editing.includes('Add a web address'));
});

test('design: room-wide settings and block looks change by style, are checked, and become attributes and a stylesheet', () => {
  const s = makeStore({ dir: tmp() });
  const r = s.create({ title: 'W', company: 'Globex', owner: OWNER, page: { content: [{ type: 'section', props: { id: 'sec', content: [{ type: 'heading', props: { id: 'hd', text: 'Hi' } }] } }] } }, 'a');
  s.addFile(r.id, { fid: 'img1', kind: 'image', title: 'Bg', size: 5, mime: 'image/png' }, 'a');
  s.style(r.id, { design: { palette: 'warm', accent: '#FF6600', corners: 'sharp' }, blocks: [{ block_id: 'sec', look: { bg: 'image', bg_image: 'img1', overlay: 'dark', space: 'custom', space_top: 40, space_bottom: 8 } }, { block_id: 'hd', look: { text: 'custom', text_color: '#abcdef' } }] }, 'a');
  const page = s.get(r.id).page;
  assert.equal(page.root.props.accent, '#ff6600');
  assert.throws(() => s.style(r.id, { design: { palette: 'neon' } }, 'a'), /one of neutral, warm, cool, contrast/);
  assert.throws(() => s.style(r.id, { design: { nope: 1 } }, 'a'), /isn't a design setting/);
  assert.throws(() => s.style(r.id, { blocks: [{ block_id: 'missing', look: {} }] }, 'a'), /no block "missing"/);
  assert.throws(() => s.style(r.id, { blocks: [{ block_id: 'hd', look: { text_color: 'red;}' } }] }, 'a'), /#rrggbb/);
  s.style(r.id, { design: { accent: null } }, 'a');
  assert.equal(s.get(r.id).page.root.props.accent, undefined);
  const css = designCss(page, (fid) => `/r/tok/f/${fid}`);
  assert.match(css, /:root, \.ed-room \{ --accent: #ff6600; --on-accent: #ffffff; \}/);
  assert.match(css, /\[data-b="sec"\] \{ --block-img: url\("\/r\/tok\/f\/img1"\); --spt: 40px; --spb: 8px; \}/);
  assert.match(css, /\[data-b="hd"\] \{ --block-ink: #abcdef; \}/);
  const html = roomPage({ v: { version: 1, title: 'W', company: 'Globex', owner: OWNER, files: s.get(r.id).files, page }, seller: 'Acme', people: [], url: (fid) => `/r/tok/f/${fid}`, css: '/r/tok/design.css' });
  assert.match(html, /<html lang="en" data-palette="warm"[^>]* data-corners="sharp"/);
  assert.ok(html.includes('<link rel="stylesheet" href="/r/tok/design.css">'));
  const sec = /<section class="([^"]*)"[^>]*data-b="sec"/.exec(html)[1].split(' ');
  for (const c of ['bg-image', 'ov-dark', 'sp-custom']) assert.ok(sec.includes(c), c);
  assert.ok(/class="[^"]*tx-custom[^"]*"[^>]*data-b="hd"/.test(html));
});

test('embed links from known sites become their players; others are refused', () => {
  const src = (u) => (embedSrc(u) || {}).src;
  assert.equal(src('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10'), 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ');
  assert.equal(src('https://youtu.be/dQw4w9WgXcQ'), 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ');
  assert.equal(src('https://vimeo.com/123456789/abcdef1234'), 'https://player.vimeo.com/video/123456789?h=abcdef1234');
  assert.equal(src('https://www.loom.com/share/0123456789abcdef'), 'https://www.loom.com/embed/0123456789abcdef');
  assert.equal(src('https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMn/edit#gid=0'), 'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMn/preview');
  assert.equal(src('https://docs.google.com/presentation/d/e/2PACX-1vAbCd/pub'), 'https://docs.google.com/presentation/d/e/2PACX-1vAbCd/embed');
  assert.match(src('https://www.figma.com/design/AbCdEf123/Name'), /^https:\/\/www\.figma\.com\/embed\?embed_host=share&url=https%3A%2F%2Fwww\.figma\.com%2Fdesign/);
  assert.equal(src('https://calendly.com/acme/30min'), 'https://calendly.com/acme/30min');
  for (const bad of ['http://youtu.be/dQw4w9WgXcQ', 'https://evil.example/watch?v=x', 'javascript:alert(1)', 'https://calendly.com/a"onload', 'https://user:pw@youtu.be/dQw4w9WgXcQ']) assert.equal(embedSrc(bad), null, bad);
});

test('a room has one link that works only while it is live; a reset replaces it', () => {
  const s = makeStore({ dir: tmp() });
  const r = s.create({ title: 'Rollout', company: 'Globex', owner: OWNER, page: { content: [] } }, 'dana@acme.example');
  const p = s.addPerson(r.id, { name: 'Sam Ortiz', email: 'Sam@Globex.example' }, 'dana@acme.example');
  assert.equal(p.email, 'sam@globex.example');
  assert.equal(p.token, undefined, 'people get no link of their own');
  assert.match(r.token, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(s.byToken(r.token), null);
  assert.throws(() => s.publish(r.id, '', 'dana@acme.example'), /at least one block/);
  s.update(r.id, { page: page('A rollout plan') }, 'dana@acme.example');
  const v = s.publish(r.id, '', 'dana@acme.example');
  assert.equal(v.version, 1);
  assert.deepEqual([s.byToken(r.token).room.id, s.byToken(r.token).person], [r.id, null]);
  assert.throws(() => s.addPerson(r.id, { name: 'Sam again', email: 'sam@globex.example' }, 'x'), /already on this room's People list/);
  const old = r.token;
  s.resetLink(r.id, 'dana@acme.example');
  assert.equal(s.byToken(old), null);
  assert.equal(s.byToken(s.get(r.id).token).room.id, r.id);
  assert.equal(s.byToken('nope'), null);
});

test('discarding unpublished changes puts the draft back to the published version', () => {
  const s = makeStore({ dir: tmp() });
  const by = 'dana@acme.example';
  const r = s.create({ title: 'Rollout', company: 'Globex', owner: OWNER, page: page('First plan') }, by);
  assert.throws(() => s.discard(r.id, by), /hasn't been published yet/);
  s.addFile(r.id, { fid: 'pdf1', kind: 'pdf', title: 'Price list', size: 5 }, by);
  s.publish(r.id, '', by);
  assert.throws(() => s.discard(r.id, by), /no unpublished changes/);

  s.update(r.id, { title: 'Renamed', company: 'Globex Corp', page: page('Second plan') }, by);
  s.addFile(r.id, { fid: 'pdf2', kind: 'pdf', title: 'Extra', size: 5 }, by);
  s.addFile(r.id, { fid: 'img1', kind: 'image', title: 'Map', size: 5, mime: 'image/png' }, by);
  s.updateFile(r.id, 'pdf1', { title: 'Prices' }, by);
  assert.equal(s.get(r.id).draft_changed, true);

  const back = s.discard(r.id, by);
  assert.equal(back.draft_changed, false);
  assert.deepEqual([back.title, back.company], ['Rollout', 'Globex']);
  assert.match(JSON.stringify(back.page), /First plan/);
  assert.doesNotMatch(JSON.stringify(back.page), /Second plan/);
  assert.deepEqual(back.files.map((f) => [f.id, f.title]), [['pdf1', 'Price list'], ['img1', 'Map']], 'published PDFs as they were; an unused picture stays');
  assert.deepEqual(s.version(r.id, 1).page, back.page, 'the published version is unchanged');

  const lay = s.makeLayout({ onboarding: page('Layout') }, OWNER, by);
  assert.throws(() => s.discard(lay.id, by), /tab layout isn't published/);
});

test('a person\'s own link maps to them until they are removed; a room without a link gets one on start', () => {
  const dir = tmp();
  const s = makeStore({ dir });
  const r = s.create({ title: 'Rollout', company: 'Globex', owner: OWNER, page: page('A plan') }, 'dana@acme.example');
  const p = s.addPerson(r.id, { name: 'Sam Ortiz', email: 'sam@globex.example' }, 'dana@acme.example');
  s.publish(r.id, '', 'dana@acme.example');
  // A room on file with no room token, and a person with their own link.
  const file = path.join(dir, 'rooms', r.id, 'room.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete saved.token;
  saved.people[0].token = 'legacyTokenForSam000000000000000';
  fs.writeFileSync(file, JSON.stringify(saved));
  const again = makeStore({ dir });
  assert.match(again.get(r.id).token, /^[A-Za-z0-9_-]{32}$/, 'a room link is made on start');
  assert.equal(again.byToken('legacyTokenForSam000000000000000').person.id, p.id);
  again.revokePerson(r.id, p.id, 'dana@acme.example');
  assert.equal(again.byToken('legacyTokenForSam000000000000000'), null);
});

test('a published version stays as it was while the draft changes', () => {
  const dir = tmp();
  const s = makeStore({ dir });
  const r = s.create({ title: 'W', company: 'Globex', owner: OWNER, page: page('First') }, 'a');
  s.publish(r.id, '', 'a');
  s.update(r.id, { page: page('Second') }, 'a');
  assert.equal(s.version(r.id, 1).page.content[0].props.headline, 'First');
  assert.equal(s.get(r.id).draft_changed, true);
  const again = makeStore({ dir });
  assert.equal(again.get(r.id).page.content[0].props.headline, 'Second');
});

test('a room saved with content fields and a video opens as a page of blocks', () => {
  const dir = tmp();
  const s = makeStore({ dir });
  const r = s.create({ title: 'W', company: 'Globex', owner: OWNER }, 'a');
  const file = path.join(dir, 'rooms', r.id, 'room.json');
  const old = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete old.page;
  old.content = { headline: 'Old headline', price: { total: '900' }, faq: [{ q: 'Q?', a: 'A.' }] };
  old.video = { id: 'vid1', kind: 'video', title: 'Intro', size: 10 };
  fs.writeFileSync(file, JSON.stringify(old));
  const r2 = makeStore({ dir }).get(r.id);
  assert.equal(r2.content, undefined);
  assert.deepEqual(r2.page.content.map((b) => b.type), ['hero', 'price', 'people', 'files', 'faq']);
  assert.equal(r2.page.content[0].props.headline, 'Old headline');
  assert.equal(r2.page.content[0].props.video, 'vid1');
  assert.equal(r2.files[0].id, 'vid1');
});

test('team templates are saved without files or contact, and make new rooms', () => {
  const dir = tmp();
  const s = makeStore({ dir });
  const r = s.create({ title: 'W', company: 'Globex', owner: OWNER, template: 'quick-quote' }, 'a');
  s.addFile(r.id, { fid: 'img1', kind: 'image', title: 'Map', size: 5, mime: 'image/png' }, 'a');
  const withImage = { ...r.page, content: [...r.page.content, { type: 'image', props: { id: 'i1', image: 'img1', caption: 'Where' } }] };
  s.update(r.id, { page: withImage }, 'a');
  const t = s.saveTemplate({ name: 'Pilot', about: 'For pilots', page: s.get(r.id).page }, 'dana@acme.example');
  assert.equal(t.page.content.at(-1).props.image, undefined);
  assert.equal(t.page.root.props.contact_name, undefined);
  const again = makeStore({ dir });
  assert.ok(again.templates().some((x) => x.id === t.id && x.team && x.name === 'Pilot'));
  const other = again.create({ title: 'X', company: 'Initech', owner: { email: 'ann@acme.example', name: 'Ann Lee' }, template: t.id }, 'ann');
  assert.equal(other.page.root.props.contact_name, 'Ann Lee');
  assert.equal(other.page.content.length, 4);
  assert.throws(() => again.removeTemplate('proposal'), /can't be deleted/);
  again.removeTemplate(t.id);
  assert.ok(!again.templates().some((x) => x.id === t.id));
  assert.throws(() => again.create({ title: 'Y', company: 'G', owner: OWNER, template: 'nope' }, 'a'), /no template/);
});

test('removing a file empties the blocks that showed it', () => {
  const s = makeStore({ dir: tmp() });
  const r = s.create({ title: 'W', company: 'Globex', owner: OWNER, page: { content: [] } }, 'a');
  s.addFile(r.id, { fid: 'v1', kind: 'video', title: 'Demo', size: 5 }, 'a');
  s.update(r.id, { page: { content: [{ type: 'video', props: { id: 'v', video: 'v1' } }] } }, 'a');
  assert.equal(s.get(r.id).page.content[0].props.video, 'v1');
  s.removeFile(r.id, 'v1', 'a');
  assert.equal(s.get(r.id).page.content[0].props.video, undefined);
});

test('"new since your last visit" lists the notes of versions published since', () => {
  const s = makeStore({ dir: tmp() });
  const r = s.create({ title: 'W', company: 'Globex', owner: OWNER, page: page('H') }, 'a');
  const p = s.addPerson(r.id, { name: 'Sam' }, 'a');
  s.publish(r.id, 'First version', 'a');
  assert.deepEqual(s.newSince(s.get(r.id), p), []);
  s.markSeen(s.get(r.id), p);
  s.update(r.id, { page: page('H2') }, 'a');
  s.publish(r.id, 'Prices updated', 'a');
  s.publish(r.id, 'Case study added', 'a');
  assert.deepEqual(s.newSince(s.get(r.id), p), ['Prices updated', 'Case study added']);
  s.markSeen(s.get(r.id), p);
  assert.deepEqual(s.newSince(s.get(r.id), p), []);
});

test('events keep only known types, blocks and files, and add up per person', () => {
  const s = makeStore({ dir: tmp() });
  const r = s.create({ title: 'W', company: 'Globex', owner: OWNER, page: page('H', [{ type: 'price', props: { id: 'price-1', title: 'The price' } }]) }, 'a');
  const p = s.addPerson(r.id, { name: 'Sam' }, 'a');
  s.publish(r.id, '', 'a');
  const n = s.record(s.get(r.id), p, [
    { type: 'open' }, { type: 'section', section: 'price-1', ms: 4000 }, { type: 'section', section: 'evil', ms: 1 },
    { type: 'section', section: '<x>', ms: 1 }, { type: 'file', file: 'f1' }, { type: 'file', file: 'other' },
    { type: 'leave', ms: 99999999999 }, { type: 'x' },
  ], { device: 'phone', fileIds: new Set(['f1']), sectionIds: new Set(['hero-1', 'price-1']) });
  assert.equal(n, 4);
  const a = s.activity(r.id);
  assert.equal(a.people[0].visits, 1);
  assert.equal(a.people[0].device, 'phone');
  assert.equal(a.people[0].ms, 6 * 3600_000);
  assert.deepEqual(a.sections, [{ section: 'price-1', label: 'The price', ms: 4000 }]);
  assert.deepEqual(a.files, [{ file: 'Removed file', opens: 1 }]);
});

test('the rooms pages carry the same design system file as the launcher', () => {
  const here = path.dirname(new URL(import.meta.url).pathname);
  assert.equal(fs.readFileSync(path.join(here, '..', 'public', 'tokens.css'), 'utf8'), fs.readFileSync(path.join(here, '..', '..', '..', 'launcher', 'tokens.css'), 'utf8'),
    'stack/rooms/public/tokens.css is a copy of launcher/tokens.css: copy it again');
});

test('the room page escapes what the seller typed', () => {
  const v = {
    version: 1, title: 'W', company: '<b>Globex</b>', owner: OWNER, files: [],
    page: { root: { props: { contact_name: 'Dana "D" <Reyes>' } }, content: [
      { type: 'hero', props: { id: 'h', headline: '<script>alert(1)</script>' } },
      { type: 'faq', props: { id: 'f', items: [{ q: 'Q', a: '"quoted" & <em>' }] } },
      { type: 'people', props: { id: 'p' } },
    ] },
  };
  const html = roomPage({ v, seller: 'Acme', people: [{ name: 'Sam <x>' }], url: () => '#' });
  assert.ok(!html.includes('<script>alert'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('&lt;b&gt;Globex&lt;/b&gt;'));
  assert.ok(html.includes('Sam &lt;x&gt;'));
  assert.ok(html.includes('&quot;quoted&quot; &amp; &lt;em&gt;'));
  assert.ok(!/\sstyle="/.test(html), 'no inline styles (the page CSP has no unsafe-inline)');
});

test('search matches every word in title, company, owner or people, by status and owner, a page at a time', () => {
  let t = Date.parse('2026-01-05T10:00:00Z');
  const s = makeStore({ dir: tmp(), now: () => new Date(t += 1000) });
  for (let i = 0; i < 30; i++) s.create({ title: `Room ${i}`, company: i % 2 ? 'Globex' : 'Initech', owner: i < 5 ? { email: 'ann@acme.example', name: 'Ann' } : OWNER }, 'x');
  const g = s.list().find((r) => r.company === 'Globex');
  s.addPerson(g.id, { name: 'Priya Shah', email: 'priya@globex.example' }, 'x');
  s.archive(s.list().find((r) => r.company === 'Initech').id, 'x');

  const all = s.search({});
  assert.equal(all.total, 30);
  assert.equal(all.rooms.length, 25);
  assert.equal(all.next_offset, 25);
  assert.equal(s.search({ offset: 25 }).rooms.length, 5);
  assert.equal(s.search({ offset: 25 }).next_offset, null);
  assert.equal(s.search({ q: 'globex room' }).total, 15);
  assert.equal(s.search({ q: 'priya' }).rooms[0].id, g.id);
  assert.equal(s.search({ q: 'priya@globex' }).total, 1);
  assert.equal(s.search({ status: 'open' }).total, 29);
  assert.equal(s.search({ status: 'archived' }).total, 1);
  assert.equal(s.search({ owner: 'ann@acme.example' }).total, 5);
  assert.equal(s.search({ limit: 1000 }).rooms.length, 30);
  assert.equal(s.search({ limit: 0 }).rooms.length, 25);
  assert.equal(s.search({ limit: 1 }).rooms.length, 1);

  // Sorting and column filters.
  assert.deepEqual(s.search({ sort: 'title', dir: 'asc', limit: 3 }).rooms.map((r) => r.title), ['Room 0', 'Room 1', 'Room 2']);
  assert.deepEqual(s.search({ sort: 'title', dir: 'desc', limit: 1 }).rooms.map((r) => r.title), ['Room 29']);
  assert.equal(s.search({ sort: 'people', dir: 'desc', limit: 1 }).rooms[0].id, g.id);
  assert.equal(s.search({ sort: 'nope' }).rooms[0].title, 'Room 29');
  assert.equal(s.search({ company: 'glob' }).total, 15);
  assert.equal(s.search({ title: 'room 1' }).total, 11);
  assert.equal(s.search({ by: 'ann' }).total, 5);
  assert.equal(s.search({ people: '1' }).total, 1);
  assert.equal(s.search({ people: '0', status: '' }).total, 29);
  assert.equal(s.search({ updated: '1' }).total, 30);
  assert.equal(s.search({ updated: 'older' }).total, 0);
});

test('activity totals are read once, then follow new events without reading the files again', () => {
  const s = makeStore({ dir: tmp() });
  const r = s.create({ title: 'W', company: 'Globex', owner: OWNER, page: page('H') }, 'a');
  const p = s.addPerson(r.id, { name: 'Sam' }, 'a');
  s.publish(r.id, '', 'a');
  s.record(s.get(r.id), p, [{ type: 'open' }, { type: 'section', section: 'hero-1', ms: 1000 }], {});
  assert.equal(s.activity(r.id).people[0].visits, 1);
  const read = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = (...a) => { if (String(a[0]).includes('events-')) reads++; return read(...a); };
  try {
    s.record(s.get(r.id), p, [{ type: 'open' }, { type: 'section', section: 'hero-1', ms: 500 }], {});
    const a = s.activity(r.id);
    assert.equal(a.people[0].visits, 2);
    assert.deepEqual(a.sections, [{ section: 'hero-1', label: 'H', ms: 1500 }]);
    assert.equal(reads, 0);
  } finally {
    fs.readFileSync = read;
  }
});

test('a team template keeps the images and videos its page shows; each room gets its own copies', () => {
  const dir = tmp();
  const s = makeStore({ dir });
  const r = s.create({ title: 'Src', company: 'Globex', owner: OWNER, page: page('Hi', [{ type: 'image', props: { id: 'img-1', image: 'a1b2c3d4e5f6', alt: 'Team photo' } }]) }, 'a');
  for (const [fid, kind] of [['a1b2c3d4e5f6', 'image'], ['b1b2c3d4e5f6', 'image'], ['c1b2c3d4e5f6', 'pdf']]) {
    fs.writeFileSync(s.filePath(r.id, fid), `bytes-${fid}`);
    s.addFile(r.id, { fid, kind, title: fid, size: 5, mime: 'image/png' }, 'a');
  }
  s.update(r.id, { page: page('Hi', [{ type: 'image', props: { id: 'img-1', image: 'a1b2c3d4e5f6', alt: 'Team photo' } }]) }, 'a');
  const t = s.saveTemplate({ name: 'With picture', page: s.get(r.id).page, room: r.id }, 'a');
  assert.deepEqual(t.files.map((f) => f.id), ['a1b2c3d4e5f6'], 'only the image the page shows');

  const n = s.create({ title: 'New', company: 'Initech', owner: OWNER, template: t.id }, 'b');
  assert.equal(n.files.length, 1);
  const fid = n.files[0].id;
  assert.notEqual(fid, 'a1b2c3d4e5f6');
  assert.equal(n.page.content.find((b) => b.type === 'image').props.image, fid);
  assert.equal(fs.readFileSync(s.filePath(n.id, fid), 'utf8'), 'bytes-a1b2c3d4e5f6');

  const o = s.create({ title: 'Other', company: 'Umbrella', owner: OWNER, template: 'blank' }, 'b');
  const p1 = s.templatePage(t.id, o.id, 'b');
  const p2 = s.templatePage(t.id, o.id, 'b');
  assert.equal(s.get(o.id).files.length, 1, 'starting again from it twice copies once');
  assert.equal(p1.content.find((b) => b.type === 'image').props.image, p2.content.find((b) => b.type === 'image').props.image);

  const bare = s.saveTemplate({ name: 'No room', page: s.get(r.id).page }, 'a');
  assert.equal(bare.files, undefined);
  assert.equal(bare.page.content.find((b) => b.type === 'image').props.image, undefined);

  s.removeTemplate(t.id);
  assert.equal(fs.existsSync(path.join(dir, 'templates', t.id)), false);
  assert.equal(fs.existsSync(s.filePath(n.id, fid)), true, 'rooms keep their copies');
});

test('the top bar\'s Price link and the hero\'s See the price go to a Price options block when there\'s no Price block', () => {
  const pg = { root: { props: {} }, content: [
    { type: 'hero', props: { id: 'h1', headline: 'Hi', button: 'price' } },
    { type: 'row', props: { id: 'r1', columns: '1', col1: [{ type: 'options', props: { id: 'opt1', options: [{ name: 'Basic', price: 100 }] } }] } },
  ] };
  const ctx = contextFor(pg, { seller: 'Acme', company: 'Globex' });
  assert.match(renderTop(pg, ctx), /<a href="#b-opt1">/);
  assert.match(renderBlock(pg.content[0], ctx), /<a class="btn primary" href="#b-opt1">See the price<\/a>/);
  const both = { ...pg, content: [...pg.content, { type: 'price', props: { id: 'p1', lines: [] } }] };
  assert.match(renderTop(both, contextFor(both, { seller: 'Acme', company: 'Globex' })), /<a href="#b-opt1">/, 'the first one on the page wins');
  const none = { root: { props: {} }, content: [pg.content[0]] };
  const c2 = contextFor(none, { seller: 'Acme', company: 'Globex' });
  assert.doesNotMatch(renderTop(none, c2), /#price|#b-opt/);
  assert.doesNotMatch(renderBlock(none.content[0], c2), /See the price/);
});

test('the seller\'s preview loads the room script, so the price total moves; Accept stays off', () => {
  const v = { version: 1, title: 'Pilot', company: 'Globex', owner: OWNER, files: [], page: { root: { props: {} }, content: [{ type: 'options', props: { id: 'o', options: [{ name: 'Basic', price: 100 }], sign_template: '12' } }] } };
  const html = roomPage({ v, seller: 'Acme', people: [], url: () => '#', preview: true });
  assert.match(html, /<script src="\/a\/room-app\.js" defer>/);
  assert.match(html, /data-accept="o" disabled/);
});

test('the bottom bar\'s main button is Accept and sign when the room can be accepted; Email becomes secondary', () => {
  const pg = { root: { props: { contact_email: 'dana@acme.example', contact_name: 'Dana Reyes' } }, content: [
    { type: 'row', props: { id: 'r1', columns: '1', col1: [{ type: 'options', props: { id: 'opt1', currency: 'USD', options: [{ name: 'Basic', price: 40 }, { name: 'Pro', price: 150, recommended: true }] } }] } },
  ] };
  const base = { seller: 'Acme', company: 'Globex' };
  const open = renderBar(pg, contextFor(pg, { ...base, acceptable: true }));
  assert.match(open, /<button type="button" class="btn primary" data-accept-bar="opt1">Accept and sign<\/button>/);
  assert.match(open, /<a class="btn ghost" href="mailto:/);
  assert.match(open, /<strong class="bar-total">150 USD<\/strong>/, 'the total comes from a Price options block inside a row too');
  const none = renderBar(pg, contextFor(pg, { ...base, acceptable: false }));
  assert.doesNotMatch(none, /data-accept-bar/);
  assert.match(none, /<a class="btn primary" href="mailto:/);
  const preview = renderBar(pg, contextFor(pg, { ...base, preview: true }));
  assert.match(preview, /data-accept-bar="opt1" disabled/);
  const signing = renderBar(pg, contextFor(pg, { ...base, acceptable: false, deal: { status: 'signing', option: 1, addons: [], signing_url: 'https://sign.acme.test/sign/x' } }));
  assert.match(signing, /<a class="btn primary" href="https:\/\/sign\.acme\.test\/sign\/x">Continue signing<\/a>/);
  const signed = renderBar(pg, contextFor(pg, { ...base, acceptable: false, deal: { status: 'signed', option: 1, addons: [] } }));
  assert.doesNotMatch(signed, /data-accept-bar|Continue signing/);
});

test('customers pick light, dark or auto: a switch in the top bar, applied from the head before the page draws', () => {
  const pg = { root: { props: {} }, content: [{ type: 'hero', props: { id: 'h1', headline: 'Hi' } }] };
  const top = renderTop(pg, contextFor(pg, { seller: 'Acme', company: 'Globex' }));
  assert.match(top, /<div class="theme-switch" role="group" aria-label="Colours">/);
  for (const [v, name] of [['auto', 'Auto'], ['light', 'Light'], ['dark', 'Dark']]) assert.match(top, new RegExp(`data-theme-pick="${v}" aria-pressed="false"[^>]*><svg[^]*?<span class="sr">${name}</span>`));
  assert.doesNotMatch(renderTop(pg, contextFor(pg, { seller: 'Acme', company: 'Globex', editing: true })), /theme-switch/, 'not in the editor');
  const v = { version: 1, title: 'Pilot', company: 'Globex', owner: OWNER, files: [], page: { root: { props: { theme: 'dark' } }, content: pg.content } };
  const html = roomPage({ v, seller: 'Acme', people: [], url: () => '#', preview: true });
  assert.match(html, /<html lang="en" data-theme="dark"/);
  assert.ok(html.indexOf('<script src="/a/theme.js"></script>') < html.indexOf('</head>'), 'the choice is applied in the head');
});

test('the top bar links the blocks the seller picks, in page order; Price, People, Files and Questions are on unless turned off', () => {
  const pg = { root: { props: {} }, content: [
    { type: 'hero', props: { id: 'h1', headline: 'Hi' } },
    { type: 'plan', props: { id: 'plan1', title: 'Action plan', steps: [], nav: true } },
    { type: 'options', props: { id: 'opt1', options: [{ name: 'Basic', price: 40 }] } },
    { type: 'files', props: { id: 'f1', title: 'Files', nav: false } },
    { type: 'faq', props: { id: 'q1', title: 'Questions', items: [], nav_text: 'FAQ' } },
    { type: 'text', props: { id: 't1', title: 'Why us' } },
  ] };
  const clean = cleanPage(pg);
  const top = renderTop(clean, contextFor(clean, { seller: 'Acme', company: 'Globex' }));
  const links = [...top.matchAll(/<a href="([^"]+)">([^<]+)<\/a>/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(links, [['#b-plan1', 'Action plan'], ['#b-opt1', 'Price'], ['#b-q1', 'FAQ']]);
  assert.equal(BLOCKS.plan.fields.nav.default, false);
  assert.equal(BLOCKS.faq.fields.nav.default, true);
  assert.equal(BLOCKS.hero.fields.nav, undefined, 'the hero is the top of the page');
});

test('the rooms host marks its staff pages for where.js (the hub keeps the page in its address), not the customer pages', () => {
  const caddy = fs.readFileSync(new URL('../../../caddy/Caddyfile', import.meta.url), 'utf8');
  const block = /\nhttp:\/\/\{\$ROOMS_HOST\} \{\n([\s\S]*?)\n\}\n/.exec(caddy)[1];
  const pub = /handle @public \{([\s\S]*?)\n\t\}/.exec(block)[1];
  assert.doesNotMatch(pub, /import where/);
  const staffPart = block.slice(block.lastIndexOf('\thandle {'));
  assert.match(staffPart, /import where/);
});

test('the preview shows the chat box when the room\'s chat is on, sending nothing', () => {
  const v = { version: 1, title: 'Pilot', company: 'Globex', owner: OWNER, files: [], page: { root: { props: {} }, content: [{ type: 'hero', props: { id: 'h1', headline: 'Hi' } }] } };
  const on = roomPage({ v, seller: 'Acme', people: [], url: () => '#', preview: true, live: { chat: true } });
  assert.match(on, /<div class="chat" id="chat"[^>]* data-preview>/);
  assert.match(on, /<textarea id="chat-text"[^>]* disabled>/);
  assert.match(on, /Nothing is sent from the preview/);
  assert.doesNotMatch(roomPage({ v, seller: 'Acme', people: [], url: () => '#', preview: true }), /id="chat"/);
  assert.doesNotMatch(roomPage({ v, seller: 'Acme', people: [], url: () => '#', live: { chat: true } }), /data-preview|id="chat-text"[^>]* disabled/);
});

test('a team layout\'s page comes to a room with its own copies of the pictures it shows, once', () => {
  const s = makeStore({ dir: tmp() });
  const l = s.makeLayout({ onboarding: { root: { props: {} }, content: [{ type: 'hero', props: { id: 'h', headline: 'Welcome' } }] } }, OWNER, 'dana@acme.example');
  assert.equal(s.layout().id, l.id);
  fs.writeFileSync(s.filePath(l.id, 'img001'), 'png');
  s.addFile(l.id, { fid: 'img001', kind: 'image', title: 'Team', name: 'team.png', size: 3, mime: 'image/png' }, 'dana@acme.example');
  const pg = structuredClone(s.get(l.id).pages.onboarding);
  pg.content.push({ type: 'image', props: { id: 'i', image: 'img001' } });
  s.update(l.id, { tab: 'onboarding', page: pg }, 'dana@acme.example');
  const r = s.create({ title: 'Won', company: 'Globex', owner: OWNER, page: page('x') }, 'dana@acme.example');
  const got = s.layoutPage(r.id, 'onboarding');
  const fid = got.content.find((b) => b.type === 'image').props.image;
  assert.notEqual(fid, 'img001');
  assert.equal(fs.readFileSync(s.filePath(r.id, fid), 'utf8'), 'png');
  assert.equal(s.layoutPage(r.id, 'onboarding').content.find((b) => b.type === 'image').props.image, fid, 'copied once');
  assert.equal(s.layoutPage(r.id, 'support'), null);
  assert.equal(s.search({ status: '' }).rooms.some((x) => x.id === l.id), false);
  assert.throws(() => s.publish(l.id, '', 'x'), /isn't published/);
});

test('a template can have its own layout: its rooms start from it, other rooms from the team\'s, and deleting the template deletes it', () => {
  const s = makeStore({ dir: tmp() });
  const by = 'dana@acme.example';
  const ob = (headline) => ({ onboarding: { root: { props: {} }, content: [{ type: 'hero', props: { id: 'h', headline } }] } });
  const team = s.makeLayout(ob('Team start'), OWNER, by);
  const src = s.create({ title: 'Src', company: 'Acme', owner: OWNER, page: page('Pitch') }, by);
  const a = s.saveTemplate({ name: 'Pilot', page: src.page }, by);
  const b = s.saveTemplate({ name: 'Renewal', page: src.page }, by);
  const own = s.makeLayout(ob('Pilot start'), OWNER, by, a.id);
  assert.equal(own.layout_for, a.id);
  assert.match(own.title, /Pilot/);
  assert.throws(() => s.makeLayout(ob('Again'), OWNER, by, a.id), /already exists/);
  assert.throws(() => s.makeLayout(ob('Nope'), OWNER, by, 't-none'), /no template/);
  assert.equal(s.layout().id, team.id, 'no template: the team\'s layout');
  assert.equal(s.layout(a.id).id, own.id);
  assert.equal(s.layoutFor(b.id).id, team.id, 'a template without its own falls back to the team\'s');
  assert.equal(s.layoutFor(undefined).id, team.id);
  assert.equal(s.layouts().length, 2);

  const ra = s.create({ title: 'A', company: 'Globex', owner: OWNER, template: a.id }, by);
  const rb = s.create({ title: 'B', company: 'Initech', owner: OWNER, template: b.id }, by);
  assert.equal(s.layoutPage(ra.id, 'onboarding').content[0].props.headline, 'Pilot start');
  assert.equal(s.layoutPage(rb.id, 'onboarding').content[0].props.headline, 'Team start');

  // A room's page records its template when one is applied.
  s.update(rb.id, { page: page('Now a pilot'), template: a.id }, by);
  assert.equal(s.get(rb.id).template, a.id);
  s.update(rb.id, { template: 't-none' }, by);
  assert.equal(s.get(rb.id).template, a.id, 'an unknown template is ignored');

  s.removeTemplate(a.id);
  assert.equal(s.layout(a.id), null);
  assert.equal(s.get(own.id), null);
  assert.equal(fs.existsSync(path.dirname(s.filePath(own.id, 'x'))), false, 'its folder is gone');
  assert.equal(s.layoutPage(ra.id, 'onboarding').content[0].props.headline, 'Team start');
});

test('a layout\'s PDFs come with their tab, once, and show only on that tab, never on the proposal', () => {
  const s = makeStore({ dir: tmp() });
  const by = 'dana@acme.example';
  const filesBlock = { type: 'files', props: { id: 'fb', title: 'Guides', group: 'all' } };
  const l = s.makeLayout({
    onboarding: { root: { props: {} }, content: [{ type: 'hero', props: { id: 'h', headline: 'Welcome' } }, filesBlock] },
    support: { root: { props: {} }, content: [{ type: 'hero', props: { id: 'h2', headline: 'Help' } }, filesBlock] },
  }, OWNER, by);
  for (const [fid, tab] of [['pdf001', 'onboarding'], ['pdf002', 'support'], ['pdf003', undefined]]) {
    fs.writeFileSync(s.filePath(l.id, fid), '%PDF');
    s.addFile(l.id, { fid, kind: 'pdf', title: `Guide ${fid}`, name: `${fid}.pdf`, size: 4, tab }, by);
  }
  assert.equal(s.get(l.id).files.find((f) => f.id === 'pdf003').tab, undefined, 'no tab: every tab');
  const r = s.create({ title: 'Won', company: 'Globex', owner: OWNER, page: page('x', [filesBlock]) }, by);
  s.layoutPage(r.id, 'onboarding');
  s.layoutPage(r.id, 'onboarding');
  const got = s.get(r.id).files;
  assert.deepEqual(got.map((f) => [f.title, f.tab]), [['Guide pdf001', 'onboarding'], ['Guide pdf003', 'onboarding']], 'the onboarding PDFs (and untabbed ones), once');
  assert.ok(got.every((f) => f.from.startsWith(`layout/${l.id}/`)));
  s.layoutPage(r.id, 'support');
  assert.deepEqual(s.get(r.id).files.filter((f) => f.tab === 'support').map((f) => f.title), ['Guide pdf002']);

  const v = { version: 1, title: 'Won', company: 'Globex', owner: OWNER, files: s.get(r.id).files, page: s.get(r.id).page, phase: 'onboarding',
    pages: { onboarding: s.layoutPage(r.id, 'onboarding'), support: s.layoutPage(r.id, 'support') } };
  const html = (tab) => roomPage({ v, seller: 'Acme', people: [], url: () => '#', tab });
  assert.match(html('onboarding'), /Guide pdf001/);
  assert.doesNotMatch(html('onboarding'), /Guide pdf002/);
  assert.match(html('support'), /Guide pdf002/);
  assert.doesNotMatch(html('proposal'), /Guide pdf00/, 'tab PDFs stay off the proposal');

  const one = s.get(r.id).files.find((f) => f.title === 'Guide pdf001');
  s.updateFile(r.id, one.id, { tab: '' }, by);
  assert.equal(s.get(r.id).files.find((f) => f.id === one.id).tab, undefined, 'back to every tab');
  assert.throws(() => s.updateFile(r.id, one.id, { tab: 'proposal' }, by), /onboarding or support/);
});

test('Design is one for the whole room: a change on any tab reaches every page, the signed proposal included', () => {
  const s = makeStore({ dir: tmp() });
  const r = s.create({ title: 'W', company: 'Globex', owner: OWNER, page: page('Hi') }, 'a');
  s.update(r.id, { page: { ...page('Hi'), root: { props: { palette: 'warm' } } } }, 'a');
  s.startOnboarding(r.id, { onboarding: { root: { props: { palette: 'cool', contact_name: 'Lee' } }, content: [] }, support: page('Help') }, 'a');
  let now = s.get(r.id);
  assert.equal(now.pages.onboarding.root.props.palette, 'warm', 'a new tab takes the room design');
  assert.equal(now.pages.onboarding.root.props.contact_name, 'Lee', 'and keeps its own contact');
  s.update(r.id, { tab: 'support', page: { root: { props: { ...now.pages.support.root.props, palette: 'contrast', accent: '#336699' } }, content: now.pages.support.content } }, 'a');
  now = s.get(r.id);
  for (const p of [now.page, now.pages.onboarding, now.pages.support]) {
    assert.equal(p.root.props.palette, 'contrast');
    assert.equal(p.root.props.accent, '#336699');
  }
  assert.equal(now.page.content[0].props.headline, 'Hi', 'the proposal blocks stay as signed');
  s.update(r.id, { tab: 'onboarding', page: { root: { props: { palette: 'neutral' } }, content: [] } }, 'a');
  assert.equal(s.get(r.id).page.root.props.accent, '#336699', 'only the settings that changed are taken');
  s.style(r.id, { design: { palette: 'cool' } }, 'a');
  assert.equal(s.get(r.id).pages.support.root.props.palette, 'cool', 'room_style reaches the tabs');
});

test('the room stylesheet has the colours picked on tab blocks too', () => {
  const look = { bg: 'custom', bg_color: '#112233' };
  const v = { page: { root: { props: {} }, content: [] }, pages: { support: { root: { props: {} }, content: [{ type: 'text', props: { id: 'tx1', look } }] } } };
  assert.match(roomCss(v), /\[data-b="tx1"\] \{ --block-bg: #112233/);
});

test('activity leaves out removed people who never opened the room', () => {
  const s = makeStore({ dir: tmp() });
  const r = s.create({ title: 'W', company: 'Globex', owner: OWNER, page: page('H') }, 'a');
  const sam = s.addPerson(r.id, { name: 'Sam', email: 'sam@globex.example' }, 'a');
  s.addPerson(r.id, { name: 'Kim', email: 'kim@globex.example' }, 'a');
  const lee = s.addPerson(r.id, { name: 'Lee', email: 'lee@globex.example' }, 'a');
  s.publish(r.id, '', 'a');
  s.record(s.get(r.id), lee, [{ type: 'open' }, { type: 'click', section: 'hero-1', x: 1, y: 1 }], {});
  s.revokePerson(r.id, sam.id, 'a');
  s.revokePerson(r.id, lee.id, 'a');
  const a = s.activity(r.id);
  assert.deepEqual(a.people.map((p) => [p.name, !!p.removed]), [['Kim', false], ['Lee', true]]);
  assert.equal(a.clicks[0].who, 1);
});

test('a file click is labelled with the file title alone', () => {
  assert.equal(fileLabel('Welcome pack Welcome packPDF · 120 KB'), 'Welcome pack');
  assert.equal(fileLabel('How to add your team to the account How to add your team t'), 'How to add your team to the account');
  assert.equal(fileLabel('Price sheet'), 'Price sheet');
  const s = makeStore({ dir: tmp() });
  const r = s.create({ title: 'W', company: 'Globex', owner: OWNER, page: page('H') }, 'a');
  const p = s.addPerson(r.id, { name: 'Sam' }, 'a');
  s.publish(r.id, '', 'a');
  s.record(s.get(r.id), p, [{ type: 'open' }, { type: 'click', section: 'hero-1', x: 1, y: 1, kind: 'file', label: 'Terms Terms PDF · 2 KB' }], {});
  assert.equal(s.activity(r.id).clicked[0].label, 'Terms');
});
