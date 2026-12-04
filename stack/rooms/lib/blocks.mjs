// The blocks a room page is built from: their fields (read by the Puck editor
// and by Claude), the check that cleans a page before it's saved, and the HTML
// each block and the page's top and bottom bars render to. Used by the server
// and, bundled, by the editor.

import { cleanRich, richText } from './richtext.mjs';
import { embedSrc, EMBED_SITES } from './embeds.mjs';

// A room's files as one tab shows them: those for every tab, and the PDFs
// that belong to that tab (a file's `tab`).
export const filesOn = (files, tab) => (files || []).filter((f) => !f.tab || f.tab === tab);

export class ContentError extends Error {
  constructor(message) { super(message); this.userMessage = message; }
}

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const initials = (name) => String(name || '?').trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?';
const paras = (t) => esc(t).split(/\n{2,}/).map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`).join('');

export function day(iso) {
  if (!iso) return '';
  const d = new Date(iso.length === 10 ? `${iso}T12:00:00Z` : iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

export function size(n) {
  if (!n) return '';
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

// --- fields -----------------------------------------------------------------------
// A neutral description of each field: the editor turns it into Puck fields,
// Claude reads it, and clean() enforces it.

const T = (label, max, extra = {}) => ({ type: 'text', label, max, ...extra });
const A = (label, max, extra = {}) => ({ type: 'textarea', label, max, ...extra });
const S = (label, options, extra = {}) => ({ type: 'select', label, options, ...extra });
const C = (label, extra = {}) => ({ type: 'checkbox', label, ...extra });
const L = (label, item, max, extra = {}) => ({ type: 'list', label, item, max, ...extra });
const F = (label, kind) => ({ type: 'file', label, kind });
const D = (label) => ({ type: 'date', label });
const kicker = (dflt) => T('Small label above the title', 40, { default: dflt });
const U = (label) => ({ type: 'url', label });
const R = (label, max) => ({ type: 'richtext', label, max });
const G = (label, fields) => ({ type: 'group', label, fields });
// A slot holds other blocks; `allow` lists the block types it takes.
const SL = (label, allow) => ({ type: 'slot', label, allow });
// Look: background, space above and below, content width and alignment.
const COLOR = (label) => ({ type: 'color', label });
const NUM = (label, min, max) => ({ type: 'number', label, min, max });
const MONEY = (label) => ({ type: 'number', label, min: 0, max: 100000000, decimals: 2 });
const LOOK = G('Look', {
  bg: S('Background', [['none', 'None'], ['soft', 'Soft'], ['white', 'White'], ['dark', 'Dark'], ['brand', 'Brand colour'], ['custom', 'A colour you pick'], ['image', 'An image']], { default: 'none' }),
  bg_color: COLOR('Background colour'),
  bg_image: F('Background image', 'image'),
  overlay: S('Shade over the image', [['none', 'None'], ['light', 'Light'], ['dark', 'Dark']], { default: 'dark' }),
  text: S('Text colour', [['auto', 'Automatic'], ['dark', 'Dark text'], ['light', 'Light text'], ['custom', 'A colour you pick']], { default: 'auto' }),
  text_color: COLOR('Text colour'),
  space: S('Space above and below', [['none', 'None'], ['s', 'Small'], ['m', 'Medium'], ['l', 'Large'], ['xl', 'Extra large'], ['custom', 'Exact (pixels)']], { default: 'm' }),
  space_top: NUM('Space above (px)', 0, 320),
  space_bottom: NUM('Space below (px)', 0, 320),
  width: S('Content width', [['narrow', 'Narrow'], ['normal', 'Normal'], ['wide', 'Wide'], ['full', 'Full width']], { default: 'normal' }),
  align: S('Text alignment', [['left', 'Left'], ['center', 'Centre']], { default: 'left' }),
  size: S('Text size', [['s', 'Small'], ['m', 'Normal'], ['l', 'Large']], { default: 'm' }),
  border: C('Border around the block', { default: false }),
  shadow: C('Shadow under the block', { default: false }),
});
// The page settings that make up the room-wide design.
export const DESIGN_KEYS = ['theme', 'accent', 'palette', 'font_head', 'font_body', 'heading_size', 'heading_weight', 'corners', 'buttons', 'button_style', 'density'];
// Which Look fields show, given the other choices (the editor hides the rest).
export const LOOK_SHOWN = {
  bg_color: (l) => l.bg === 'custom',
  bg_image: (l) => l.bg === 'image',
  overlay: (l) => l.bg === 'image',
  text_color: (l) => l.text === 'custom',
  space_top: (l) => l.space === 'custom',
  space_bottom: (l) => l.space === 'custom',
};
const GAP = S('Gap', [['s', 'Small'], ['m', 'Medium'], ['l', 'Large']], { default: 'm' });
// Button and label text: empty means the automatic wording (AUTO below).
const W = (label, placeholder) => T(label, 60, { placeholder, auto: true });

export const ROOT = {
  theme: S('Light or dark', [['auto', "Follow the visitor's device"], ['light', 'Always light'], ['dark', 'Always dark']], { default: 'auto' }),
  accent: COLOR('Accent colour (empty: the workspace brand)'),
  palette: S('Palette', [['neutral', 'Neutral'], ['warm', 'Warm'], ['cool', 'Cool'], ['contrast', 'High contrast']], { default: 'neutral' }),
  font_head: S('Heading font', [['brand', 'Workspace font'], ['sans', 'Sans'], ['serif', 'Serif'], ['rounded', 'Rounded'], ['geometric', 'Geometric'], ['humanist', 'Humanist'], ['mono', 'Mono']], { default: 'brand' }),
  font_body: S('Text font', [['brand', 'Workspace font'], ['sans', 'Sans'], ['serif', 'Serif'], ['rounded', 'Rounded'], ['geometric', 'Geometric'], ['humanist', 'Humanist'], ['mono', 'Mono']], { default: 'brand' }),
  heading_size: S('Heading size', [['s', 'Smaller'], ['m', 'Normal'], ['l', 'Larger'], ['xl', 'Huge']], { default: 'm' }),
  heading_weight: S('Heading weight', [['500', 'Medium'], ['600', 'Semibold'], ['700', 'Bold'], ['800', 'Heavy']], { default: '700' }),
  corners: S('Corners', [['sharp', 'Sharp'], ['soft', 'Soft'], ['round', 'Round']], { default: 'round' }),
  buttons: S('Button shape', [['square', 'Square'], ['rounded', 'Rounded'], ['pill', 'Pill']], { default: 'rounded' }),
  button_style: S('Main button style', [['filled', 'Filled'], ['outline', 'Outline']], { default: 'filled' }),
  density: S('Space between sections', [['compact', 'Compact'], ['comfortable', 'Comfortable'], ['airy', 'Airy']], { default: 'comfortable' }),
  contact_name: T('Contact name', 80),
  contact_role: T('Contact role', 80),
  contact_email: { type: 'email', label: 'Contact email' },
  booking_url: { type: 'url', label: 'Booking page link (https://…)' },
  bar: C('Sticky bar with Email and Book a call', { default: true }),
  bar_total: T('Total shown in the sticky bar', 30),
  bar_label: W('Sticky bar: word before the total', 'Total'),
  bar_email_text: W('Sticky bar: Email button', 'Email <first name>'),
  bar_book_text: W('Sticky bar: Book a call button', 'Book a call'),
  nav_price: W('Top bar link to the price', 'Price'),
  nav_people: W('Top bar link to people', 'People'),
  nav_files: W('Top bar link to files', 'Files'),
  nav_faq: W('Top bar link to questions', 'Questions'),
};

export const BLOCKS = {
  hero: {
    label: 'Hero', about: 'The top of the room: headline, note and a contact card or intro video.',
    fields: {
      eyebrow: T('Small line above the headline', 80),
      headline: T('Headline', 140),
      intro: A('Your note to them', 800),
      side: S('Beside the text', [['contact', 'Contact card'], ['video', 'Intro video'], ['none', 'Nothing']], { default: 'contact' }),
      video: F('Intro video', 'video'),
      button: S('Main button', [['price', 'See the price'], ['book', 'Book a call'], ['email', 'Email'], ['none', 'None']], { default: 'price' }),
      button_text: W('Main button text', 'See the price / Book a call with … / Email …'),
      card_email_text: W('Contact card: Email button', 'Email <first name>'),
      card_book_text: W('Contact card: Book a call button', 'Book a call'),
      style: S('Style', [['dark', 'Dark'], ['light', 'Light'], ['accent', 'Brand colour']], { default: 'dark' }),
    },
  },
  facts: {
    label: 'Key facts', about: 'A band of up to 6 facts, each a label and a value.',
    fields: { look: LOOK, items: L('Facts', { label: T('Label', 30), value: T('Value', 40) }, 6) },
  },
  next_step: {
    label: 'Next step', about: 'The one next step, who does it and by when.',
    fields: { look: LOOK, label: kicker('Next step'), text: T('What happens next', 160), who: T('Who', 60), due: D('By (date)'), by_text: W('Word before the date', 'by') },
  },
  quote: {
    label: 'Quote', about: 'Words from the customer or another customer, with who said them.',
    fields: { look: LOOK, label: kicker('You said'), quote: A('Quote', 400), by: T('Who said it', 100), style: S('Style', [['light', 'Light'], ['accent', 'Brand colour'], ['dark', 'Dark']], { default: 'light' }) },
  },
  steps: {
    label: 'Steps', about: 'Numbered steps, as a list or as cards in a row, e.g. the plan.',
    fields: { look: LOOK, label: kicker("So we'll"), title: T('Title', 100), items: L('Steps', { text: T('Step', 200), detail: A('More about it', 600) }, 8), layout: S('Layout', [['list', 'Numbered list'], ['cards', 'Numbered cards in a row']], { default: 'list' }), style: S('Style', [['dark', 'Dark'], ['light', 'Light']], { default: 'dark' }) },
  },
  text: {
    label: 'Text', about: 'A title and paragraphs of text (blank line between paragraphs).',
    fields: { look: LOOK, label: kicker(''), title: T('Title', 120), body: A('Text', 4000) },
  },
  columns: {
    label: 'Text columns', about: 'One to four side-by-side titles with text, as cards or plain; one column per item.',
    fields: {
      look: LOOK,
      items: L('Columns', { title: T('Title', 100), body: A('Text', 1500) }, 4, { min: 1 }),
      card: C('Show each as a card', { default: true }),
    },
  },
  options: {
    label: 'Price options', about: 'Options to choose from and add-ons, with a live total; the customer accepts and signs from the room.',
    fields: { look: LOOK,
      label: kicker('Your options'), title: T('Title', 120, { default: 'Choose what fits' }), intro: A('Text', 600),
      currency: T('Currency (e.g. USD)', 3, { default: 'USD' }),
      unit_label: T('Priced per (e.g. employees, seats; empty: each option has one price)', 40),
      quantity: NUM('How many (with Priced per)', 1, 1000000),
      unit_group: NUM('Sold in groups of (prices are per group; 1: per unit)', 1, 100000),
      quantity_editable: C('The customer can change how many'),
      quantity_min: NUM('Fewest the customer can choose', 1, 1000000),
      quantity_max: NUM('Most the customer can choose', 1, 1000000),
      options: L('Options', { name: T('Name', 80), price: MONEY('Price (per group with Priced per)'), per: T('Per (e.g. year)', 20), one_time: MONEY('One-time fee, added to the first payment'), one_time_label: T('What the one-time fee is for', 60), about: A('About it', 400), features: A('What it includes (one per line)', 1500), recommended: C('Recommended') }, 4, { min: 1 }),
      addons: L('Add-ons', { name: T('Name', 80), price: MONEY('Price'), per: T('Per (e.g. year)', 20), per_unit: C('Priced per group too (with Priced per)'), about: A('About it', 300) }, 10),
      discounts: L('Discounts (off the first payment)', {
        label: T('What the customer sees (e.g. Free set-up if you accept by June 30)', 120),
        kind: S('Kind', [['amount', 'An amount'], ['percent', 'A percentage']], { default: 'amount' }),
        value: MONEY('Amount, or percentage (0 to 100)'),
        on: S('Off', [['all', 'The whole first payment'], ['once', 'The one-time fees'], ['recurring', 'The plan and add-ons']], { default: 'all' }),
        until: D('Accept by (through the end of that day; empty: no end)'),
      }, 3),
      tax_note: T('Under the total', 160, { default: 'Taxes extra where they apply.' }),
      terms: A('Terms they accept when signing', 4000),
      sign_template: { type: 'signtemplate', label: 'Agreement they sign (a Sign template; empty uses the owner\'s default)' },
      accept_text: W('Accept button', 'Accept and sign'),
      valid_until: D('Valid until'),
    },
  },
  plan: {
    label: 'Joint plan', about: 'The steps to go live with an owner on each side; the customer can tick steps off and add their own.',
    fields: { look: LOOK,
      label: kicker('Joint plan'), title: T('Title', 120, { default: 'How we get you live' }), intro: A('Text', 600),
      steps: L('Steps', { title: T('Step', 140), side: S('Who', [['us', 'Us'], ['you', 'The customer'], ['both', 'Both']], { default: 'us' }), owner: T('Owner (name)', 80), due: D('Due'), done: C('Done') }, 30),
      allow_add: C('The customer can add steps', { default: true }),
    },
  },
  price: {
    label: 'Price', about: 'Price lines and a total, with Email and Book a call to go ahead.',
    fields: { look: LOOK,
      label: kicker('Your investment'), title: T('Title', 100, { default: 'The price' }), currency: T('Currency (e.g. USD)', 3),
      lines: L('Lines', { item: T('Item', 120), detail: T('Detail', 160), amount: T('Amount', 30) }, 20),
      total: T('Total', 30), note: T('Note under the price', 300), valid_until: D('Valid until'),
      actions: C('Show Email and Book a call', { default: true }),
      total_label: W('Word above the total', 'Total'),
      valid_text: W('Words before the valid-until date', 'Valid until'),
      go_text: W('Line above the buttons', 'To go ahead, tell <first name>.'),
      email_text: W('Email button', 'Email <first name>'),
      book_text: W('Book a call button', 'Book a call'),
    },
  },
  people: {
    label: 'People', about: "Who's involved: the customer's people with a link, and your team.",
    fields: { look: LOOK, label: kicker('People'), title: T('Title', 100, { default: "Who's involved" }), customers: C("Show the customer's people", { default: true }), team: L('Your team', { name: T('Name', 80), role: T('Role', 80) }, 8) },
  },
  files: {
    label: 'Files', about: "The room's PDFs, all or one group.",
    fields: { look: LOOK, label: kicker('Files'), title: T('Title', 100, { default: 'Everything your team asked for' }), note: T('Line under the title', 200), group: S('Which files', [['all', 'All'], ['read', 'To read'], ['procurement', 'For procurement']], { default: 'all' }), empty_text: W('Text when there are no files', 'No files yet.') },
  },
  faq: {
    label: 'FAQ', about: 'Questions and answers that open one at a time.',
    fields: { look: LOOK, label: kicker('Questions'), title: T('Title', 100, { default: 'Questions people ask' }), items: L('Questions', { q: T('Question', 200), a: A('Answer', 1200) }, 12) },
  },
  image: {
    label: 'Image', about: 'An uploaded image with an optional caption.',
    fields: { look: LOOK, image: F('Image', 'image'), alt: T('Describe the image (for screen readers)', 200), caption: T('Caption', 200) },
  },
  video: {
    label: 'Video', about: 'An uploaded MP4 with an optional caption.',
    fields: { look: LOOK, video: F('Video', 'video'), caption: T('Caption', 200) },
  },
  cta: {
    label: 'CTA', about: 'A call to action: a highlighted panel with a title, text and contact buttons.',
    fields: { look: LOOK, title: T('Title', 120), text: A('Text', 600), email: C('Email button', { default: true }), book: C('Book a call button', { default: true }), email_text: W('Email button text', 'Email <first name>'), book_text: W('Book a call button text', 'Book a call') },
  },
  // Layout: blocks that hold other blocks.
  section: {
    label: 'Section', about: 'A band of the page holding any blocks, with its own background, space and width.',
    fields: { look: LOOK, content: SL('Blocks in the section', null) },
  },
  row: {
    label: 'Columns', about: 'One to four columns side by side, each holding any blocks.',
    fields: {
      look: LOOK,
      layout: S('Columns', [['1', 'One'], ['1-1', 'Two equal'], ['2-1', 'Two, wider left'], ['1-2', 'Two, wider right'], ['1-1-1', 'Three equal'], ['1-1-1-1', 'Four equal']], { default: '1-1' }),
      gap: GAP,
      valign: S('Line up', [['top', 'Top'], ['center', 'Middle'], ['bottom', 'Bottom']], { default: 'top' }),
      stack: C('Stack the columns on phones', { default: true }),
      col1: SL('Column 1', 'inner'), col2: SL('Column 2', 'inner'), col3: SL('Column 3', 'inner'), col4: SL('Column 4', 'inner'),
    },
  },
  grid: {
    label: 'Grid', about: 'Blocks in a grid of 2 to 6 columns that wrap to new rows.',
    fields: { look: LOOK, columns: S('Columns', [['2', '2'], ['3', '3'], ['4', '4'], ['5', '5'], ['6', '6']], { default: '3' }), gap: GAP, items: SL('Blocks in the grid', 'inner') },
  },
  flex: {
    label: 'Flex', about: 'Blocks in a row or a column, lined up and spaced as you choose, wrapping when they run out of room.',
    fields: {
      look: LOOK,
      direction: S('Direction', [['row', 'Row'], ['column', 'Column']], { default: 'row' }),
      justify: S('Spread', [['start', 'Start'], ['center', 'Centre'], ['end', 'End'], ['between', 'Spread out']], { default: 'start' }),
      items_align: S('Line up', [['start', 'Start'], ['center', 'Centre'], ['end', 'End'], ['stretch', 'Stretch']], { default: 'start' }),
      gap: GAP,
      wrap: C('Wrap onto new lines', { default: true }),
      items: SL('Blocks in the flex', 'inner'),
    },
  },
  // Elements.
  heading: {
    label: 'Heading', about: 'A heading with an optional small label above it.',
    fields: { look: LOOK, label: T('Small label above', 40), text: T('Heading', 200), level: S('Level', [['h1', 'Page title (H1)'], ['h2', 'Section (H2)'], ['h3', 'Sub-section (H3)'], ['h4', 'Small (H4)']], { default: 'h2' }), size: S('Size', [['s', 'Small'], ['m', 'Medium'], ['l', 'Large'], ['xl', 'Extra large']], { default: 'm' }) },
  },
  rich_text: {
    label: 'Rich text', about: 'Text with bold, italic, links, lists and sub-headings.',
    fields: { look: LOOK, body: R('Text', 20000) },
  },
  button: {
    label: 'Button', about: 'A button to the price, a call, an email, a PDF or a web address.',
    fields: {
      look: LOOK, text: T('Button text', 60),
      to: S('Goes to', [['book', 'Book a call'], ['email', 'Email the contact'], ['price', 'The price on this page'], ['file', 'A PDF in this room'], ['url', 'A web address']], { default: 'book' }),
      url: U('Web address (https://…)'), file: F('PDF', 'pdf'),
      style: S('Style', [['primary', 'Filled'], ['secondary', 'Outline'], ['ghost', 'Text only']], { default: 'primary' }),
      size: S('Size', [['m', 'Normal'], ['l', 'Large']], { default: 'm' }),
    },
  },
  list: {
    label: 'List', about: 'A list with bullets, ticks or numbers.',
    fields: { look: LOOK, items: L('Items', { text: T('Item', 300) }, 30), marker: S('Marker', [['bullet', 'Bullets'], ['check', 'Ticks'], ['number', 'Numbers']], { default: 'check' }) },
  },
  card: {
    label: 'Card', about: 'A card with an optional image, a title, text and a link.',
    fields: { look: LOOK, image: F('Image', 'image'), title: T('Title', 120), text: A('Text', 1000), link_text: T('Link text', 60), url: U('Link (https://…)'), style: S('Style', [['plain', 'Plain'], ['outline', 'Outline'], ['shadow', 'Shadow'], ['dark', 'Dark']], { default: 'shadow' }) },
  },
  divider: {
    label: 'Divider', about: 'A thin line between blocks.',
    fields: { look: LOOK },
  },
  // Sections.
  feature_split: {
    label: 'Feature split', about: 'A title, short text and a list of features beside an image.',
    fields: {
      look: LOOK, label: kicker(''), title: T('Title', 140), intro: A('Text', 800),
      features: L('Features', { title: T('Feature', 120), text: A('About it', 400) }, 6),
      image: F('Image', 'image'), image_alt: T('Describe the image (for screen readers)', 200),
      side: S('Image on the', [['right', 'Right'], ['left', 'Left']], { default: 'right' }),
    },
  },
  bento: {
    label: 'Bento', about: 'A title and 3 to 5 tiles of different sizes, each with text and an optional image.',
    fields: { look: LOOK, label: kicker(''), title: T('Title', 140), intro: A('Text', 600), tiles: L('Tiles', { title: T('Title', 120), text: A('Text', 400), image: F('Image', 'image') }, 5) },
  },
  feature_grid: {
    label: 'Feature grid', about: 'A title and features as cards in 2, 3 or 4 columns.',
    fields: { look: LOOK, label: kicker(''), title: T('Title', 140), intro: A('Text', 600), columns: S('Columns', [['2', '2'], ['3', '3'], ['4', '4']], { default: '3' }), items: L('Features', { title: T('Feature', 120), text: A('About it', 400) }, 12) },
  },
  stats: {
    label: 'Stats', about: 'Big numbers with a short label each.',
    fields: { look: LOOK, label: kicker(''), title: T('Title', 140), items: L('Numbers', { value: T('Number', 20), label: T('What it counts', 80) }, 6) },
  },
  logos: {
    label: 'Logos', about: 'A row of customer or partner logos.',
    fields: { look: LOOK, title: T('Title', 140), items: L('Logos', { image: F('Logo', 'image'), name: T('Company name (for screen readers)', 80) }, 12), grey: C('Show in grey', { default: true }) },
  },
  embed: {
    label: 'Embed', about: `A video, document, form, board or calendar from another site, shown in the room. Takes links from ${EMBED_SITES}.`,
    fields: {
      look: LOOK, url: { type: 'embed', label: 'Link (https://…)' }, title: T('Describe it (for screen readers)', 120),
      ratio: S('Shape', [['16-9', 'Wide (16:9)'], ['4-3', 'Standard (4:3)'], ['1-1', 'Square'], ['tall', 'Tall (portrait)'], ['custom', 'Set height']], { default: '16-9' }),
      height: NUM('Height (px, with Set height)', 120, 2000), caption: T('Caption', 200),
    },
  },
  html: {
    label: 'HTML', about: 'Your own HTML, CSS and JavaScript, shown in a sealed-off frame: it can draw and run anything inside its box but cannot reach the rest of the room, its cookies or the customer\'s link.',
    fields: {
      look: LOOK, code: { type: 'code', label: 'HTML', max: 100000, lang: 'html' }, css: { type: 'code', label: 'CSS', max: 100000, lang: 'css' },
      js: { type: 'code', label: 'JavaScript', max: 100000, lang: 'js' }, height: NUM('Height of the box (px)', 60, 3000), title: T('Describe it (for screen readers)', 120),
    },
  },
  spacer: {
    label: 'Space', about: 'Empty space between blocks.',
    fields: { size: S('Size', [['small', 'Small'], ['medium', 'Medium'], ['large', 'Large']], { default: 'medium' }) },
  },
};

// Every block but the hero, spaces and dividers can be linked from the top
// bar; Price, Price options, People, Files and Questions are by default.
const NAV_ON = new Set(['price', 'options', 'people', 'files', 'faq']);
const NAV_NONE = new Set(['hero', 'spacer', 'divider']);
for (const [t, b] of Object.entries(BLOCKS)) {
  if (NAV_NONE.has(t)) continue;
  b.fields.nav = C('Link to it in the top bar', { default: NAV_ON.has(t) });
  b.fields.nav_text = T('Its text in the top bar (empty: its title)', 30);
}

// What each slot takes: a section takes any block but another section;
// columns and grids take elements and small sections.
const INNER = ['flex', 'embed', 'html', 'heading', 'rich_text', 'button', 'list', 'card', 'divider', 'image', 'video', 'spacer', 'quote', 'stats', 'logos', 'text', 'facts', 'next_step', 'steps', 'cta', 'faq', 'price', 'files', 'people'];
for (const b of Object.values(BLOCKS)) {
  for (const f of Object.values(b.fields)) {
    if (f.type === 'slot') f.allow = f.allow === 'inner' ? INNER : Object.keys(BLOCKS).filter((t) => t !== 'section');
  }
}
export const SLOTS = Object.fromEntries(Object.entries(BLOCKS).map(([t, b]) => [t, Object.keys(b.fields).filter((k) => b.fields[k].type === 'slot')]).filter(([, v]) => v.length));

const MAX_BLOCKS = 300;
const MAX_DEPTH = 3;
const ID = /^[A-Za-z0-9_-]{1,64}$/;

// --- cleaning -------------------------------------------------------------------------

function cleanField(f, v, where, env) {
  if (v === undefined || v === null || v === '') return undefined;
  switch (f.type) {
    case 'text': case 'textarea': {
      if (typeof v !== 'string') throw new ContentError(`${where}: needs text`);
      const s = v.replace(/\r\n?/g, '\n').trim();
      if (s.length > f.max) throw new ContentError(`${where}: at most ${f.max} characters`);
      return s || undefined;
    }
    case 'email': {
      const s = String(v).trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) || s.length > 200) throw new ContentError(`${where}: "${v}" isn't an email address`);
      return s;
    }
    case 'url': {
      const s = String(v).trim();
      if (!/^https:\/\/[^\s"'<>]+$/.test(s) || s.length > 500) throw new ContentError(`${where}: must be an https:// link`);
      return s;
    }
    case 'date': {
      const s = String(v).trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) throw new ContentError(`${where}: a date as YYYY-MM-DD`);
      return s;
    }
    case 'select': {
      if (!f.options.some(([k]) => k === v)) throw new ContentError(`${where}: one of ${f.options.map(([k]) => k).join(', ')}`);
      return v;
    }
    case 'checkbox': return v === true || v === 'true';
    case 'color': {
      const c = String(v).trim().toLowerCase();
      if (!/^#[0-9a-f]{6}$/.test(c)) throw new ContentError(`${where}: a colour as #rrggbb`);
      return c;
    }
    case 'signtemplate': {
      const id = String(v);
      if (!/^\d{1,12}$/.test(id)) throw new ContentError(`${where}: a Sign template id`);
      return id;
    }
    case 'embed': {
      const s = String(v).trim();
      if (s.length > 1000 || !embedSrc(s)) throw new ContentError(`${where}: not a link the Embed block takes (${EMBED_SITES})`);
      return s;
    }
    case 'code': {
      if (typeof v !== 'string') throw new ContentError(`${where}: needs text`);
      if (v.length > f.max) throw new ContentError(`${where}: at most ${f.max} characters`);
      return v.trim() ? v : undefined;
    }
    case 'number': {
      const n = Number(v);
      if (!Number.isFinite(n) || n < f.min || n > f.max) throw new ContentError(`${where}: a number from ${f.min} to ${f.max}`);
      return f.decimals ? Math.round(n * 100) / 100 : Math.round(n);
    }
    case 'file': {
      const fid = String(v);
      return env.files.some((x) => x.id === fid && x.kind === f.kind) ? fid : undefined;
    }
    case 'list': {
      if (!Array.isArray(v)) throw new ContentError(`${where}: a list`);
      if (v.length > f.max) throw new ContentError(`${where}: at most ${f.max} items`);
      const out = v.map((x, i) => {
        if (!x || typeof x !== 'object') throw new ContentError(`${where} ${i + 1}: an object`);
        const o = {};
        for (const [k, sub] of Object.entries(f.item)) {
          const c = cleanField(sub, x[k], `${where} ${i + 1} › ${sub.label} (${k})`, env);
          if (c !== undefined) o[k] = c;
        }
        return o;
      }).filter((o) => Object.keys(o).length);
      return out.length ? out : undefined;
    }
    case 'richtext': {
      if (typeof v !== 'string') throw new ContentError(`${where}: needs text`);
      if (v.length > f.max) throw new ContentError(`${where}: at most ${f.max} characters`);
      const html = cleanRich(v);
      return richText(html) ? html : undefined;
    }
    case 'group': {
      if (typeof v !== 'object') throw new ContentError(`${where}: an object`);
      const o = cleanProps(f.fields, v, where, env);
      return Object.keys(o).length ? o : undefined;
    }
    case 'slot': {
      if (!Array.isArray(v)) throw new ContentError(`${where}: a list of blocks`);
      if (env.depth >= MAX_DEPTH) throw new ContentError(`${where}: blocks can be inside each other at most ${MAX_DEPTH} deep`);
      const out = cleanBlocks(v, { ...env, depth: env.depth + 1, allow: f.allow }, where);
      return out.length ? out : undefined;
    }
    default: return undefined;
  }
}

function cleanBlocks(list, env, where) {
  return list.map((b, i) => {
    const def = b && BLOCKS[b.type];
    const at = `${where ? `${where} › ` : ''}${def ? def.label : 'Block'} (block ${i + 1})`;
    if (!def) throw new ContentError(`${at}: there's no "${b && b.type}" block (blocks: ${Object.keys(BLOCKS).join(', ')}).`);
    if (env.allow && !env.allow.includes(b.type)) throw new ContentError(`${at}: a ${def.label} can't go here (this takes: ${env.allow.join(', ')}).`);
    if (++env.count.n > MAX_BLOCKS) throw new ContentError(`A room can have at most ${MAX_BLOCKS} blocks.`);
    let id = b.props && typeof b.props.id === 'string' && ID.test(b.props.id) ? b.props.id : newId(b.type);
    if (env.seen.has(id)) id = newId(b.type);
    env.seen.add(id);
    return { type: b.type, props: { id, ...cleanProps(def.fields, upgradeProps(b.type, b.props), at, env) } };
  });
}

// Props saved in an older shape, in the current one.
function upgradeProps(type, props) {
  if (type === 'columns' && props && !props.items && (props.left_title || props.left_body || props.right_title || props.right_body)) {
    return { ...props, items: [{ title: props.left_title, body: props.left_body }, { title: props.right_title, body: props.right_body }] };
  }
  if (type === 'columns' && props && props.count) {
    const { count, ...rest } = props;
    return { ...rest, items: (props.items || []).slice(0, Number(count) || 4) };
  }
  return props;
}

// An HTML block's page: its HTML with its CSS in <head> and its JavaScript at
// the end of <body>; a fragment gets a page around it.
export function codeDocument({ code = '', css = '', js = '' } = {}) {
  const style = css ? `<style>\n${css.replace(/<\/style/gi, '<\\/style')}\n</style>` : '';
  const script = js ? `<script>\n${js.replace(/<\/script/gi, '<\\/script')}\n</script>` : '';
  if (/<html[\s>]/i.test(code)) {
    let doc = code;
    doc = /<\/head>/i.test(doc) ? doc.replace(/<\/head>/i, `${style}</head>`) : style + doc;
    doc = /<\/body>/i.test(doc) ? doc.replace(/<\/body>(?![\s\S]*<\/body>)/i, `${script}</body>`) : doc + script;
    return doc;
  }
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>html,body{margin:0}</style>${style}</head><body>${code}${script}</body></html>`;
}

// A block anywhere in a page (inside layout blocks too), by id.
export function findBlock(page, bid) {
  const walk = (list) => {
    for (const b of list || []) {
      if (b.props && b.props.id === bid) return b;
      for (const k of SLOTS[b.type] || []) { const hit = walk(b.props[k]); if (hit) return hit; }
    }
    return null;
  };
  return walk(page.content);
}

function cleanProps(fields, props, where, env) {
  const out = {};
  for (const [k, f] of Object.entries(fields)) {
    const c = cleanField(f, props ? props[k] : undefined, `${where} › ${f.label} (${k})`, env);
    if (c !== undefined) out[k] = c;
  }
  return out;
}

let seq = 0;
export const newId = (type) => `${type}-${Date.now().toString(36)}${(seq++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

// A page as Puck keeps it ({root: {props}, content: [{type, props: {id, …}}]}),
// cleaned: only known blocks and fields, checked values, unique ids, blocks in
// slots only where allowed and at most MAX_DEPTH deep, rich text cleaned.
export function cleanPage(page, files = []) {
  if (!page || typeof page !== 'object') throw new ContentError('The page must be an object with content.');
  const content = Array.isArray(page.content) ? page.content : [];
  const env = { files, depth: 0, count: { n: 0 }, seen: new Set(), allow: null };
  const blocks = cleanBlocks(content, env, '');
  const root = cleanProps(ROOT, page.root && (page.root.props || page.root), 'Page settings', env);
  return { root: { props: root }, content: blocks };
}

// The blocks and fields, for Claude and the editor.
export function schema() {
  const f = (fields) => Object.fromEntries(Object.entries(fields).map(([k, x]) => [k, { ...x, ...(x.item ? { item: f(x.item) } : {}), ...(x.fields ? { fields: f(x.fields) } : {}) }]));
  return { root: f(ROOT), blocks: Object.fromEntries(Object.entries(BLOCKS).map(([k, b]) => [k, { label: b.label, about: b.about, fields: f(b.fields) }])) };
}

// A page made from a room's `content` fields and intro video.
export function fromContent(c = {}, owner = {}, video = null) {
  const id = (t) => newId(t);
  const content = [];
  content.push({ type: 'hero', props: { id: id('hero'), eyebrow: c.eyebrow, headline: c.headline, intro: c.intro, side: video ? 'video' : 'contact', ...(video ? { video: video.id } : {}), button: c.price ? 'price' : 'book', style: 'dark' } });
  if (c.facts) content.push({ type: 'facts', props: { id: id('facts'), items: c.facts } });
  if (c.next_step) content.push({ type: 'next_step', props: { id: id('next'), label: 'Next step', ...c.next_step } });
  if (c.you_said) content.push({ type: 'quote', props: { id: id('quote'), label: 'You said', quote: c.you_said.quote, by: c.you_said.by, style: 'light' } });
  if (c.we_will) content.push({ type: 'steps', props: { id: id('steps'), label: "So we'll", items: c.we_will.map((text) => ({ text })), style: 'dark' } });
  if (c.price) content.push({ type: 'price', props: { id: id('price'), label: 'Your investment', title: 'The price', actions: true, ...c.price } });
  content.push({ type: 'people', props: { id: id('people'), label: 'People', title: "Who's involved", customers: true, team: c.team } });
  content.push({ type: 'files', props: { id: id('files'), label: 'Files', title: 'Everything your team asked for', group: 'all' } });
  if (c.faq) content.push({ type: 'faq', props: { id: id('faq'), label: 'Questions', title: 'Questions people ask', items: c.faq } });
  const contact = c.contact || {};
  return {
    root: { props: { contact_name: contact.name || owner.name, contact_role: contact.role, contact_email: contact.email || owner.email, booking_url: contact.booking_url, bar: true, bar_total: c.price && c.price.total } },
    content,
  };
}

// Text fields the editor lets people type into on the page: every filled text
// field of a block and of its list items, except image descriptions and
// names (used in image descriptions and initials), plus button and label
// text (shown with its automatic wording until changed). withMarks puts
// MARK[0] + path + MARK[1] in their place.
export const MARK = ['\uE000', '\uE001'];
const NOT_INLINE = new Set(['nav_text', 'alt', 'image_alt', 'name', 'team']);
const NOT_INLINE_IN = { embed: ['title'], html: ['title'], options: ['unit_label', 'one_time_label'] };
export function inlineFields(type, props, ctx = {}) {
  const out = [];
  const text = (f) => f.type === 'text' || f.type === 'textarea';
  for (const [k, f] of Object.entries((BLOCKS[type] || {}).fields || {})) {
    if (NOT_INLINE.has(k) || (NOT_INLINE_IN[type] || []).includes(k)) continue;
    if (f.auto) {
      const value = props[k] || AUTO[type][k](ctx, props);
      if (value) out.push({ path: k, value, multi: false });
      continue;
    }
    if (text(f) && typeof props[k] === 'string' && props[k]) out.push({ path: k, value: props[k], multi: f.type === 'textarea' });
    if (f.type === 'list' && Array.isArray(props[k])) {
      props[k].forEach((item, i) => {
        for (const [sk, sf] of Object.entries(f.item)) {
          if (!NOT_INLINE.has(sk) && !(NOT_INLINE_IN[type] || []).includes(sk) && text(sf) && item && typeof item[sk] === 'string' && item[sk]) out.push({ path: `${k}[${i}].${sk}`, value: item[sk], multi: sf.type === 'textarea' });
        }
      });
    }
  }
  return out;
}

export function withMarks(props, fields) {
  const p = structuredClone(props);
  for (const { path } of fields) {
    const m = /^(\w+)(?:\[(\d+)\]\.(\w+))?$/.exec(path);
    if (m[2] === undefined) p[m[1]] = MARK[0] + path + MARK[1];
    else p[m[1]][Number(m[2])][m[3]] = MARK[0] + path + MARK[1];
  }
  return p;
}

// The automatic wording of button and label fields left empty.
const firstOf = (ctx) => (ctx.contact && ctx.contact.name ? ctx.contact.name.split(/\s+/)[0] : 'us');
export const AUTO = {
  options: { accept_text: () => 'Accept and sign' },
  root: {
    bar_label: () => 'Total', bar_email_text: (c) => `Email ${firstOf(c)}`, bar_book_text: () => 'Book a call',
    nav_price: () => 'Price', nav_people: () => 'People', nav_files: () => 'Files', nav_faq: () => 'Questions',
  },
  hero: {
    button_text: (c, p) => ({ price: 'See the price', book: `Book a call with ${firstOf(c)}`, email: `Email ${firstOf(c)}` })[p.button || 'price'] || '',
    card_email_text: (c) => `Email ${firstOf(c)}`, card_book_text: () => 'Book a call',
  },
  next_step: { by_text: () => 'by' },
  price: {
    total_label: () => 'Total', valid_text: () => 'Valid until', go_text: (c) => `To go ahead, tell ${firstOf(c)}.`,
    email_text: (c) => `Email ${firstOf(c)}`, book_text: () => 'Book a call',
  },
  files: { empty_text: () => 'No files yet.' },
  cta: { email_text: (c) => `Email ${firstOf(c)}`, book_text: () => 'Book a call' },
};
// A button or label field's text: what was typed, or the automatic wording.
const word = (type, p, k, ctx) => (p[k] ? p[k] : AUTO[type][k](ctx, p));

// --- rendering -------------------------------------------------------------------------
// ctx: { seller, company, contact {name, role, email, booking_url}, people
// [{name}], files [{id, kind, title, size, purpose}], url(fid, view) }.

export function contactOf(root = {}) {
  return { name: root.contact_name || '', role: root.contact_role || '', email: root.contact_email || '', booking_url: root.booking_url || '' };
}

// Money as the room shows it: 4,800 or 4,800.50, with the currency code.
export function moneyText(n, cur = '') {
  const s = Number(n).toLocaleString('en-US', { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 });
  return cur ? `${s} ${cur}` : s;
}
export const defaultOption = (p) => Math.max(0, (p.options || []).findIndex((o) => o.recommended));
// Whether a Price options block prices its options per unit (Priced per set).
export const perUnit = (p) => !!String(p.unit_label || '').trim();
// The quantity priced: `asked` (the customer's choice) or the block's own,
// kept within the block's fewest and most.
export function quantityOf(p, asked) {
  const min = p.quantity_min || 1;
  const max = Math.max(min, p.quantity_max || 1000000);
  const own = p.quantity || 1;
  const n = asked === undefined || asked === null || asked === '' ? own : Math.round(Number(asked));
  return Math.min(max, Math.max(min, Number.isFinite(n) ? n : own));
}
// Groups of `unit_group` needed for a quantity, rounded up.
export const groupsOf = (p, qty) => (perUnit(p) ? Math.ceil(qty / Math.max(1, p.unit_group || 1)) : 1);
const num = (n) => (typeof n === 'number' ? n : 0);
const cents = (n) => Math.round(n * 100) / 100;
// Whether a discount still counts at `now`: through the end of its Accept-by
// day in every time zone.
export const discountOn = (d, now = Date.now()) => !d.until || now <= Date.parse(`${d.until}T23:59:59-12:00`);
// The price of an option and add-ons: each line (unit price, count, amount),
// the one-time part, what follows it, and the total.
export function priceOf(p, option, addons = [], asked, now = Date.now()) {
  const qty = perUnit(p) ? quantityOf(p, asked) : 1;
  const g = groupsOf(p, qty);
  const o = (p.options || [])[option];
  const lines = [];
  if (o) {
    lines.push({ name: o.name, unit_price: num(o.price), count: g, amount: cents(num(o.price) * g), per: o.per, about: o.about, main: true });
    if (num(o.one_time)) lines.push({ name: o.one_time_label || 'One-time fee', unit_price: num(o.one_time), count: 1, amount: num(o.one_time), once: true });
  }
  for (const i of addons) {
    const a = (p.addons || [])[i];
    if (!a) continue;
    const c = a.per_unit && perUnit(p) ? g : 1;
    lines.push({ name: a.name, unit_price: num(a.price), count: c, amount: cents(num(a.price) * c), per: a.per, about: a.about });
  }
  const sum = (f) => cents(lines.filter(f).reduce((t, l) => t + l.amount, 0));
  const base = { all: sum(() => true), once: sum((l) => l.once), recurring: sum((l) => !l.once) };
  const after = base.recurring;
  const off = [];
  (p.discounts || []).forEach((d, i) => {
    if (!discountOn(d, now)) return;
    const from = base[d.on] ?? base.all;
    const amount = d.kind === 'percent' ? cents((from * Math.min(100, num(d.value))) / 100) : Math.min(num(d.value), from);
    if (amount > 0) off.push({ name: d.label || 'Discount', unit_price: -amount, count: 1, amount: -amount, discount: true, index: i, until: d.until || '' });
  });
  const total = Math.max(0, cents(base.all + off.reduce((t, l) => t + l.amount, 0)));
  return { qty, groups: g, lines: [...lines, ...off], total, once: base.once, after, saved: cents(-off.reduce((t, l) => t + l.amount, 0)) };
}
// The total for an option and add-ons, from the block's own prices.
export function totalOf(p, option, addons = [], asked, now) {
  return priceOf(p, option, addons, asked, now).total;
}
// Each tax with a rate above zero on priced lines: { name, rate, amount },
// rounded per line as Invoices rounds it.
export function taxOf(lines, taxes) {
  return (taxes || []).filter((t) => t && Number(t.rate) > 0).map((t) => ({
    name: String(t.name || 'Tax'), rate: Number(t.rate),
    amount: cents((lines || []).reduce((s, l) => s + cents((l.amount * Number(t.rate)) / 100), 0)),
  }));
}
// The total with taxes added, never below zero.
export const withTax = (total, taxes) => Math.max(0, cents(total + (taxes || []).reduce((s, t) => s + t.amount, 0)));
// An option's name with the quantity, as the agreement and quote show it.
export function optionLabel(p, o, qty) {
  return perUnit(p) ? `${o.name}, ${Number(qty).toLocaleString('en-US')} ${String(p.unit_label).trim()}` : o.name;
}
// A plan step's key, from its title, so customers' ticks follow the step.
export function stepKey(title) {
  let h = 5381;
  for (const ch of String(title || '')) h = ((h * 33) ^ ch.charCodeAt(0)) >>> 0;
  return 's' + h.toString(36);
}

function links(ctx, subject) {
  const c = ctx.contact;
  return {
    mail: c.email ? `mailto:${encodeURIComponent(c.email)}?subject=${encodeURIComponent(subject || '')}` : '',
    book: ctx.bookUrl || c.booking_url || '',
    first: c.name ? c.name.split(/\s+/)[0] : 'us',
  };
}

const head = (p, fallback) => (p.label || p.title || fallback ? `<h2 class="h">${p.label ? `<span class="kicker">${esc(p.label)}</span>` : ''}${esc(p.title || fallback || '')}</h2>` : '');
// Classes for a block's Look (background, space, width, alignment).
export function lookClass(p = {}) {
  const l = p.look || {};
  return `bg-${l.bg || 'none'} sp-${l.space || 'm'} w-${l.width || 'normal'} al-${l.align || 'left'}`
    + `${l.bg === 'image' ? ` ov-${l.overlay || 'dark'}` : ''}${l.text && l.text !== 'auto' ? ` tx-${l.text}` : ''}${l.size && l.size !== 'm' ? ` ts-${l.size}` : ''}`
    + `${l.border ? ' has-border' : ''}${l.shadow ? ' has-shadow' : ''}`;
}
export const flexClass = (p = {}) => `flexbox d-${p.direction || 'row'} j-${p.justify || 'start'} a-${p.items_align || 'start'} g-${p.gap || 'm'}${p.wrap === false ? '' : ' wraps'}`;

// The room-wide design as data- attributes for <html> (or the editor's page
// wrapper); room.css styles each choice.
export function designAttrs(root = {}) {
  const pick = (k, dflt) => (ROOT[k].options.some(([v]) => v === root[k]) ? root[k] : dflt);
  return {
    'data-palette': pick('palette', 'neutral'), 'data-font-head': pick('font_head', 'brand'), 'data-font-body': pick('font_body', 'brand'),
    'data-hsize': pick('heading_size', 'm'), 'data-hweight': pick('heading_weight', '700'), 'data-corners': pick('corners', 'round'),
    'data-buttons': pick('buttons', 'rounded'), 'data-button-style': pick('button_style', 'filled'), 'data-density': pick('density', 'comfortable'),
  };
}

// Text that reads on a colour: near-black or white.
function onColor(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.4 ? '#0a0a0b' : '#ffffff';
}

// The room's own stylesheet: the accent colour and each block's picked
// colours, background image and exact spacing. Values are checked colours,
// numbers and file links, so nothing typed reaches the CSS.
export function designCss(page, url = () => '') {
  const out = [];
  const root = (page.root && page.root.props) || {};
  const hex = (v) => (typeof v === 'string' && /^#[0-9a-f]{6}$/.test(v) ? v : '');
  if (hex(root.accent)) out.push(`:root, .ed-room { --accent: ${root.accent}; --on-accent: ${onColor(root.accent)}; }`);
  const walk = (list) => (list || []).forEach((b) => {
    const l = (b.props && b.props.look) || {};
    const id = String(b.props && b.props.id || '').replace(/[^A-Za-z0-9_-]/g, '');
    const rules = [];
    if (l.bg === 'custom' && hex(l.bg_color)) rules.push(`--block-bg: ${l.bg_color}`, `--block-on: ${onColor(l.bg_color)}`);
    if (l.bg === 'image' && l.bg_image) { const u = url(l.bg_image); if (u && /^[A-Za-z0-9/_.-]+$/.test(u)) rules.push(`--block-img: url("${u}")`); }
    if (l.text === 'custom' && hex(l.text_color)) rules.push(`--block-ink: ${l.text_color}`);
    if (l.space === 'custom') {
      const n = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.min(320, Math.round(Number(v)))) : 0);
      rules.push(`--spt: ${n(l.space_top)}px`, `--spb: ${n(l.space_bottom)}px`);
    }
    if (id && rules.length) out.push(`[data-b="${id}"] { ${rules.join('; ')}; }`);
    for (const k of SLOTS[b.type] || []) walk(b.props[k]);
  });
  walk(page.content);
  return out.join('\n');
}
// The design stylesheet for a room version: the proposal's design, with the
// blocks of the proposal and of every tab.
export function roomCss(v, url) {
  const content = [...v.page.content, ...Object.values(v.pages || {}).flatMap((p) => (p && p.content) || [])];
  return designCss({ root: v.page.root, content }, url);
}
export const rowClass = (p = {}) => `cols-row l-${p.layout || '1-1'} g-${p.gap || 'm'} v-${p.valign || 'top'}${p.stack === false ? '' : ' stack'}`;
export const gridClass = (p = {}) => `cols-grid c-${p.columns || '3'} g-${p.gap || 'm'}`;
export const columnCount = (p = {}) => String(p.layout || '1-1').split('-').length;
// The opening tag of a block's section; only top-level blocks are tracked.
const open = (ctx, b, cls = '', id = '') => `<section class="blk blk-${b.type} ${lookClass(b.props)}${cls ? ' ' + cls : ''}" id="${esc(id || 'b-' + b.props.id)}" data-b="${esc(b.props.id)}"${ctx.depth ? '' : ` data-section="${esc(b.props.id)}"`}>`;
const wrap = (ctx, b, cls, inner) => `${open(ctx, b, cls)}<div class="wrap">${inner}</div></section>`;
const kids = (list, ctx) => (list || []).map((c) => renderBlock(c, { ...ctx, depth: (ctx.depth || 0) + 1 })).join('');
const secHead = (p) => `${p.label || p.title ? `<h2 class="h">${p.label ? `<span class="kicker">${esc(p.label)}</span>` : ''}${esc(p.title || '')}</h2>` : ''}${p.intro ? `<div class="prose lead">${paras(p.intro)}</div>` : ''}`;
// An image file's <img>, with its width and height when known. With
// `ctx.firstImage`, the page's first image loads at once and the rest when
// scrolled near.
const imgTag = (ctx, f, alt, cls) => {
  const first = !!ctx.firstImage && !ctx.firstImage.done;
  if (first) ctx.firstImage.done = true;
  const dims = f.w && f.h ? ` width="${Number(f.w)}" height="${Number(f.h)}"` : '';
  return `<img${cls === undefined ? '' : ` class="${cls}"`} src="${ctx.url(f.id)}" alt="${esc(alt || '')}"${dims}${first ? ' fetchpriority="high"' : ' loading="lazy"'}>`;
};
const img = (ctx, fid, alt, cls = '') => {
  const f = fileOf(ctx, fid);
  if (f) return imgTag(ctx, f, alt, cls);
  return ctx.editing ? `<div class="placeholder ${cls}">Drop an image here</div>` : '';
};
const fileOf = (ctx, fid) => (ctx.files || []).find((f) => f.id === fid);
// Where links to the price go: the first Price or Price options block.
const priceLink = (ctx) => (ctx.types ? ctx.priceHref || '' : '#price');

const RENDER = {
  hero(b, ctx) {
    const p = b.props;
    const { mail, book, first } = links(ctx, ctx.title);
    const c = ctx.contact;
    const video = p.side === 'video' && fileOf(ctx, p.video);
    const card = p.side === 'contact' && (c.name || c.email) ? `<div class="contact-card">
      <div class="who"><span class="avatar big">${esc(initials(c.name))}</span><div><div class="name">${esc(c.name)}</div>${c.role ? `<div class="muted">${esc(c.role)}</div>` : ''}</div></div>
      <div class="two">${mail ? `<a class="btn primary" href="${mail}">${esc(word('hero', p, 'card_email_text', ctx))}</a>` : ''}${book ? `<a class="btn" href="${esc(book)}" target="_blank" rel="noopener">${esc(word('hero', p, 'card_book_text', ctx))}</a>` : ''}</div></div>` : '';
    const side = video ? `<video class="video" controls playsinline preload="metadata" src="${ctx.url(video.id)}" data-file="${esc(video.id)}"></video>` : card;
    const btn = {
      price: priceLink(ctx) ? `<a class="btn primary" href="${esc(priceLink(ctx))}">${esc(word('hero', p, 'button_text', ctx))}</a>`
        : ctx.editing ? `<span class="btn primary off">${esc(word('hero', p, 'button_text', ctx))}</span><span class="ed-why on-dark">Add a Price or Price options block, or pick another main button</span>` : '',
      book: book ? `<a class="btn primary" href="${esc(book)}" target="_blank" rel="noopener">${esc(word('hero', p, 'button_text', ctx))}</a>` : '',
      email: mail ? `<a class="btn primary" href="${mail}">${esc(word('hero', p, 'button_text', ctx))}</a>` : '',
    }[p.button || 'price'] || '';
    return `<section class="blk blk-hero hero ${esc(p.style || 'dark')}" id="b-${esc(p.id)}" data-b="${esc(p.id)}"${ctx.depth ? '' : ` data-section="${esc(p.id)}"`}>
  <div class="dots" aria-hidden="true"></div><div class="ring" aria-hidden="true"></div>
  <div class="wrap hero-grid">
    <div class="hero-text">
      ${p.eyebrow ? `<span class="eyebrow">${esc(p.eyebrow)}</span>` : ''}
      <h1>${esc(p.headline || ctx.title || '')}</h1>
      ${p.intro ? `<div class="note"><span class="avatar">${esc(initials(c.name))}</span><div>${paras(p.intro)}${c.name ? `<span class="by">${esc(c.name)}</span>` : ''}</div></div>` : ''}
      ${btn ? `<div class="actions">${btn}</div>` : ''}
    </div>
    ${side || (ctx.newNotes && ctx.newNotes.length) ? `<div class="hero-side">${side}${ctx.newNotes && ctx.newNotes.length ? `<div class="new-card"><span class="dot" aria-hidden="true"></span><span><strong>New since your last visit:</strong> ${esc(ctx.newNotes.join(' · '))}</span></div>` : ''}</div>` : ''}
  </div>
</section>`;
  },
  facts: (b, ctx) => wrap(ctx, b, '', `<dl class="facts">${(b.props.items || []).map((f) => `<div><dt>${esc(f.label || '')}</dt><dd>${esc(f.value || '')}</dd></div>`).join('')}</dl>`),
  next_step: (b, ctx) => {
    const p = b.props;
    return wrap(ctx, b, '', `<div class="next"><span class="label">${esc(p.label || 'Next step')}</span><span class="what">${esc(p.text || '')}</span><span class="when">${[p.who, p.due ? `${word('next_step', p, 'by_text', ctx)} ${day(p.due)}` : ''].filter(Boolean).map(esc).join(' · ')}</span></div>`);
  },
  quote: (b, ctx) => {
    const p = b.props;
    return wrap(ctx, b, '', `<figure class="card said ${esc(p.style || 'light')}">${p.label ? `<span class="kicker">${esc(p.label)}</span>` : ''}<blockquote>${esc(p.quote || '')}</blockquote>${p.by ? `<figcaption>${esc(p.by)}</figcaption>` : ''}</figure>`);
  },
  steps: (b, ctx) => {
    const p = b.props;
    const items = (p.items || []).map((s) => `<li><span class="step-t">${esc(s.text || '')}</span>${s.detail ? `<span class="step-d">${esc(s.detail)}</span>` : ''}</li>`).join('');
    if (p.layout === 'cards') return wrap(ctx, b, '', `${p.label || p.title ? `<h2 class="h">${p.label ? `<span class="kicker">${esc(p.label)}</span>` : ''}${esc(p.title || '')}</h2>` : ''}<ol class="steps-cards ${p.style === 'light' ? 'light' : 'dark'}">${items}</ol>`);
    return wrap(ctx, b, '', `<div class="card ${p.style === 'light' ? '' : 'dark'}">${p.label ? `<span class="kicker">${esc(p.label)}</span>` : ''}${p.title ? `<h2 class="h small">${esc(p.title)}</h2>` : ''}<ol class="steps">${items}</ol></div>`);
  },
  text: (b, ctx) => wrap(ctx, b, '', `${head(b.props)}<div class="prose">${paras(b.props.body || '')}</div>`),
  columns: (b, ctx) => {
    const p = upgradeProps('columns', b.props);
    const items = (p.items || []).slice(0, 4);
    return wrap(ctx, b, '', `<div class="tcols c-${Math.max(1, items.length)}${p.card === false ? ' plain' : ''}">${items.map((x) => `<div class="tcol">${x.title ? `<h3>${esc(x.title)}</h3>` : ''}<div class="prose">${paras(x.body || '')}</div></div>`).join('')}</div>`);
  },
  embed: (b, ctx) => {
    const p = b.props;
    const e = embedSrc(p.url);
    if (!e) return ctx.editing ? wrap(ctx, b, '', `<div class="placeholder">Paste a link in Settings: ${esc(EMBED_SITES)}</div>`) : '';
    const h = Math.max(120, Math.min(2000, Number(p.height) || 480));
    return wrap(ctx, b, '', `<figure class="figure embed r-${esc(p.ratio || '16-9')}"><iframe src="${esc(e.src)}" title="${esc(p.title || e.site)}" loading="lazy" allow="autoplay; fullscreen; picture-in-picture; clipboard-write; encrypted-media" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"${p.ratio === 'custom' ? ` height="${h}"` : ''}></iframe>${p.caption ? `<figcaption class="muted">${esc(p.caption)}</figcaption>` : ''}</figure>`);
  },
  html: (b, ctx) => {
    const p = b.props;
    if (!(p.code || p.css || p.js) || !ctx.codeUrl) return ctx.editing ? wrap(ctx, b, '', '<div class="placeholder">Write your HTML, CSS and JavaScript in Content</div>') : '';
    const h = Math.max(60, Math.min(3000, Number(p.height) || 400));
    // The server's own sandbox rule always applies; customers' pages also set
    // it on the frame (some built-in browsers refuse sandboxed frames, so the
    // team's editor and preview leave it to the server).
    const box = ctx.editing || ctx.preview ? '' : ' sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox"';
    return wrap(ctx, b, '', `<iframe class="code-frame" src="${esc(ctx.codeUrl(p.id))}"${box} height="${h}" title="${esc(p.title || 'Embedded content')}" loading="lazy" referrerpolicy="no-referrer"></iframe>`);
  },
  options: (b, ctx) => {
    const p = b.props;
    const cur = p.currency || '';
    const money = (n) => (typeof n === 'number' ? moneyText(n, cur) : '');
    const deal = ctx.deal || null;
    const unit = perUnit(p);
    const label = String(p.unit_label || '').trim();
    const size = Math.max(1, p.unit_group || 1);
    const qty = unit ? quantityOf(p, deal ? deal.quantity : undefined) : 1;
    const g = groupsOf(p, qty);
    const each = (n) => (unit ? `${money(n)} ${size > 1 ? `per ${size.toLocaleString('en-US')} ${esc(label)}` : 'each'}` : '');
    const opts = (p.options || []).map((o, i) => `<label class="opt${o.recommended ? ' rec' : ''}">
        <input type="radio" name="opt-${esc(p.id)}" value="${i}"${(deal && deal.option === i) || (!deal && (o.recommended || i === 0)) ? ' checked' : ''}${deal ? ' disabled' : ''} data-price="${num(o.price)}" data-once="${num(o.one_time)}">
        <span class="opt-body">${o.recommended ? '<span class="pill">Recommended</span>' : ''}<strong class="opt-name">${esc(o.name || '')}</strong>
        <span class="opt-price"><span data-amount>${money(cents(num(o.price) * g))}</span>${o.per ? ` <span class="muted">/ <span data-per>${esc(o.per)}</span></span>` : ''}</span>
        ${unit ? `<span class="muted small opt-unit">${each(num(o.price))}</span>` : ''}
        ${num(o.one_time) ? `<span class="muted small opt-once">+ ${money(o.one_time)} one-time${o.one_time_label ? `: ${esc(o.one_time_label)}` : ''}</span>` : ''}
        ${o.about ? `<span class="muted">${esc(o.about)}</span>` : ''}
        ${o.features ? `<ul class="ticks">${String(o.features).split('\n').filter((x) => x.trim()).map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}</span></label>`).join('');
    const adds = (p.addons || []).map((a, i) => {
      const pu = !!(a.per_unit && unit);
      return `<label class="addon"><input type="checkbox" value="${i}" data-price="${num(a.price)}"${pu ? ' data-per-unit="1"' : ''}${deal && (deal.addons || []).includes(i) ? ' checked' : ''}${deal ? ' disabled' : ''}>
        <span><strong>${esc(a.name || '')}</strong> <span class="muted"><span data-amount>${money(cents(num(a.price) * (pu ? g : 1)))}</span>${a.per ? ` / ${esc(a.per)}` : ''}${pu ? ` (${each(num(a.price))})` : ''}</span>${a.about ? `<span class="muted small">${esc(a.about)}</span>` : ''}</span></label>`;
    }).join('');
    const qtyId = `qty-${esc(p.id)}`;
    const quantity = !unit ? ''
      : p.quantity_editable && !deal
        ? `<p class="qty"><label for="${qtyId}">How many ${esc(label)}?</label> <input id="${qtyId}" type="number" name="qty" inputmode="numeric" step="1" min="${p.quantity_min || 1}"${p.quantity_max ? ` max="${p.quantity_max}"` : ''} value="${qty}"></p>`
        : `<p class="qty">For <strong data-qty>${qty.toLocaleString('en-US')}</strong> ${esc(label)}</p>`;
    const pick = priceOf(p, deal ? deal.option : defaultOption(p), deal ? deal.addons : [], deal ? deal.quantity : undefined, deal && deal.started_at ? Date.parse(deal.started_at) : undefined);
    const rates = (ctx.tax || []).filter((t) => Number(t.rate) > 0).map((t) => ({ name: String(t.name || 'Tax'), rate: Number(t.rate) }));
    const taxes = taxOf(pick.lines, rates);
    const taxRows = taxes.length ? `<div class="deal-off"><span>Before tax</span> <strong data-subtotal>${money(pick.total)}</strong></div>${taxes.map((t, i) => `<div class="deal-off"><span>${esc(t.name)} (${esc(String(t.rate))}%)</span> <strong data-tax="${i}">${money(t.amount)}</strong></div>`).join('')}` : '';
    const now = deal && deal.started_at ? Date.parse(deal.started_at) : Date.now();
    const offers = (p.discounts || []).map((d, i) => ({ d, i, on: discountOn(d, now) })).filter((x) => x.on || ctx.editing || ctx.preview);
    const offerRows = offers.map(({ d, i, on }) => {
      const hit = pick.lines.find((l) => l.discount && l.index === i);
      return `<div class="deal-off${on ? '' : ' ended'}"${on ? ` data-discount="${i}"` : ''}><span>${esc(d.label || 'Discount')}${d.until ? ` <span class="muted-on-dark small">${on ? `Accept by ${esc(day(d.until))}` : `Ended ${esc(day(d.until))}: change the date to offer it again`}</span>` : ''}</span>${on ? ` <strong data-off>−${money(hit ? -hit.amount : 0)}</strong>` : ''}</div>`;
    }).join('');
    const live = offers.filter((x) => x.on).map(({ d, i }) => ({ i, kind: d.kind === 'percent' ? 'percent' : 'amount', value: num(d.value), on: ['once', 'recurring'].includes(d.on) ? d.on : 'all' }));
    const chosen = (p.options || [])[deal ? deal.option : defaultOption(p)] || {};
    const signed = deal && deal.status === 'signed';
    const state = signed
      ? `<div class="deal-done"><strong>Accepted${deal.by ? ` by ${esc(deal.by)}` : ''} on ${esc(day(deal.signed_at || ''))}.</strong> ${deal.signed_url ? `<a href="${esc(deal.signed_url)}">Download the signed copy</a>` : ''}${deal.invoice && !deal.invoice.paid ? ` · <a href="?tab=payment">Pay invoice ${esc(deal.invoice.number)}</a>` : ''}</div>`
      : deal && deal.status === 'signing' && deal.countersigning ? `<div class="deal-done pending"><strong>Signed${deal.by ? ` by ${esc(deal.by)}` : ''}.</strong> Waiting for the countersignature.</div>`
      : deal && deal.status === 'signing' && deal.finishing ? `<div class="deal-done pending" data-finishing><strong>Signed${deal.by ? ` by ${esc(deal.by)}` : ''}.</strong> Getting the signed copy ready…</div>`
      : deal && deal.status === 'signing' ? `<div class="deal-done pending"><strong>Waiting for the signature.</strong> ${deal.signing_url ? `<a class="btn primary" href="${esc(deal.signing_url)}">Continue signing</a>` : ''}</div>`
      : '';
    const accept = ctx.preview || ctx.editing || (ctx.acceptable && (!ctx.signable || ctx.signable(p)))
      ? `<button type="button" class="btn primary wide" data-accept="${esc(p.id)}"${ctx.preview || ctx.editing ? ' disabled title="Customers accept from the room"' : ''}>${esc(word('options', p, 'accept_text', ctx))}</button>`
      : '';
    return wrap(ctx, b, 'options-blk', `${head(p, 'Choose what fits')}${p.intro ? `<p class="lead">${esc(p.intro)}</p>` : ''}
    <form class="deal-form" data-options="${esc(p.id)}"${live.length ? ` data-discounts="${esc(JSON.stringify(live))}"` : ''}${rates.length ? ` data-taxes="${esc(JSON.stringify(rates))}"` : ''}${unit ? ` data-unit="${esc(label)}" data-unit-group="${size}" data-qty="${qty}" data-qty-min="${p.quantity_min || 1}" data-qty-max="${p.quantity_max || 1000000}"` : ''}><span class="sr" data-cur>${esc(cur)}</span>
      ${quantity}
      <div class="opts">${opts}</div>
      ${adds ? `<fieldset class="addons"><legend>Add-ons</legend>${adds}</fieldset>` : ''}
      <div class="deal-total card dark">
        ${offerRows}${taxRows}
        <span class="kicker">Total${cur ? ` (${esc(cur)})` : ''}</span>
        <div class="big" data-total>${money(withTax(pick.total, taxes))}</div>
        <div class="muted-on-dark small" data-then${pick.once || pick.saved ? '' : ' hidden'}>${pick.once ? `Includes ${money(pick.once)} one-time${pick.saved ? ', before the discount' : ''}. ` : ''}Then ${money(pick.after)}${chosen.per ? ` / ${esc(chosen.per)}` : ''}${taxes.length ? ' before tax' : ''}.</div>
        ${p.tax_note && !taxes.length ? `<div class="muted-on-dark small">${esc(p.tax_note)}</div>` : ''}
        ${p.valid_until ? `<div class="muted-on-dark small">Valid until ${esc(day(p.valid_until))}</div>` : ''}
        ${state || accept}
      </div>
      ${p.terms ? `<details class="terms"><summary>Terms</summary><div class="prose">${paras(p.terms)}</div></details>` : ''}
    </form>`);
  },
  plan: (b, ctx) => {
    const p = b.props;
    const st = ctx.plan || { done: {}, added: [] };
    const steps = (p.steps || []).map((x) => ({ ...x, key: stepKey(x.title) }));
    for (const a of st.added || []) steps.push({ title: a.title, side: a.side || 'you', owner: a.owner, due: a.due, key: a.id, added: a.by || true });
    let next = false;
    const rows = steps.map((x) => {
      const mark = (st.done || {})[x.key];
      const done = !!x.done || !!mark;
      const isNext = !done && !next;
      if (isNext) next = true;
      return `<li class="step${done ? ' done' : ''}${isNext ? ' next' : ''}" data-step="${esc(x.key)}">
        <label class="tick"><input type="checkbox"${done ? ' checked' : ''}${ctx.planEditable ? '' : ' disabled'} data-plan-step="${esc(x.key)}"><span class="sr">Done</span></label>
        <span class="step-body"><strong>${esc(x.title || '')}</strong><span class="muted">${esc({ us: ctx.seller, you: ctx.company, both: 'Both' }[x.side || 'us'] || '')}${x.owner ? ` · ${esc(x.owner)}` : ''}${x.due ? ` · ${esc(day(x.due))}` : ''}${typeof x.added === 'string' ? ` · added by ${esc(x.added)}` : ''}</span>${mark && mark.by ? `<span class="done-by">Done by ${esc(mark.by)}${mark.at ? ` · ${esc(day(mark.at))}` : ''}</span>` : done ? '<span class="done-by">Done</span>' : ''}</span>
        ${isNext ? '<span class="pill">Next</span>' : ''}</li>`;
    }).join('');
    const add = ctx.planEditable && p.allow_add !== false ? `<form class="plan-add" data-plan-add><label class="sr" for="plan-new-${esc(p.id)}">A step for your side</label><input id="plan-new-${esc(p.id)}" maxlength="140" placeholder="Add a step for your side"><input type="date" aria-label="Due"><button class="btn" type="submit">Add</button></form>` : '';
    return wrap(ctx, b, 'plan-blk', `${head(p, 'How we get you live')}${p.intro ? `<p class="lead">${esc(p.intro)}</p>` : ''}<ol class="plan">${rows}</ol>${add}`);
  },
  price: (b, ctx) => {
    const p = b.props;
    const { mail, book, first } = links(ctx, ctx.title);
    return `${open(ctx, b, '', 'price')}<div class="wrap">${head(p, 'The price')}
    <div class="price-grid">
      <div class="card"><table class="lines"><tbody>
        ${(p.lines || []).map((l) => `<tr><td><strong>${esc(l.item || '')}</strong>${l.detail ? `<div class="muted">${esc(l.detail)}</div>` : ''}</td><td class="amt">${esc(l.amount || '')}</td></tr>`).join('')}
      </tbody></table>${p.note ? `<p class="muted small">${esc(p.note)}</p>` : ''}</div>
      <aside class="total card dark">
        <span class="kicker">${esc(word('price', p, 'total_label', ctx))}${p.currency ? ` (${esc(p.currency)})` : ''}</span>
        <div class="big">${esc(p.total || '')}</div>
        ${p.valid_until ? `<div class="muted-on-dark small">${esc(word('price', p, 'valid_text', ctx))} ${esc(day(p.valid_until))}</div>` : ''}
        ${p.actions !== false ? `<div class="go">${esc(word('price', p, 'go_text', ctx))}</div>${mail ? `<a class="btn primary wide" href="${mail}">${esc(word('price', p, 'email_text', ctx))}</a>` : ''}${book ? `<a class="btn ghost wide" href="${esc(book)}" target="_blank" rel="noopener">${esc(word('price', p, 'book_text', ctx))}</a>` : ''}` : ''}
      </aside>
    </div></div></section>`;
  },
  people: (b, ctx) => {
    const p = b.props;
    const card = (name, role, side) => `<div class="person"><span class="avatar big ${side}">${esc(initials(name))}</span><strong>${esc(name)}</strong>${role ? `<span class="muted">${esc(role)}</span>` : ''}<span class="tag ${side}">${side === 'us' ? esc(ctx.seller) : esc(ctx.company)}</span></div>`;
    const them = p.customers !== false ? (ctx.people || []).map((x) => card(x.name, '', 'them')) : [];
    return wrap(ctx, b, '', `${head(p, "Who's involved")}<div class="people">${them.join('')}${(p.team || []).map((x) => card(x.name || '', x.role || '', 'us')).join('')}</div>`);
  },
  files: (b, ctx) => {
    const p = b.props;
    const list = (ctx.files || []).filter((f) => f.kind === 'pdf' && (!p.group || p.group === 'all' || f.purpose === p.group));
    if (!list.length && !ctx.editing) return '';
    const card = (f) => `<a class="file" href="${ctx.url(f.id, 'view')}" data-file="${esc(f.id)}" data-title="${esc(f.title)}">
      <span class="cover ${esc(f.purpose)}" aria-hidden="true"><span class="sheet"><span class="bar"></span><span class="t">${esc(f.title)}</span><span class="l"></span><span class="l short"></span></span></span>
      <span class="meta"><strong>${esc(f.title)}</strong><span class="muted">PDF · ${esc(size(f.size))}${f.purpose === 'procurement' ? ' · for procurement' : ''}</span></span></a>`;
    return `${open(ctx, b, '', 'files')}<div class="wrap">${head(p, 'Files')}${p.note ? `<p class="muted">${esc(p.note)}</p>` : ''}
      ${list.length ? `<div class="files">${list.map(card).join('')}</div>` : `<p class="muted empty">${esc(word('files', p, 'empty_text', ctx))}</p>`}</div></section>`;
  },
  faq: (b, ctx) => {
    const p = b.props;
    return wrap(ctx, b, '', `${head(p, 'Questions people ask')}<div class="faq">${(p.items || []).map((x, i) => `<details${i === 0 ? ' open' : ''}><summary>${esc(x.q || '')}</summary>${paras(x.a || '')}</details>`).join('')}</div>`);
  },
  image: (b, ctx) => {
    const p = b.props;
    const f = fileOf(ctx, p.image);
    if (!f && !ctx.editing) return '';
    const img = f ? imgTag(ctx, f, p.alt) : '<div class="placeholder">Drop an image here</div>';
    return wrap(ctx, b, '', `<figure class="figure">${img}${p.caption ? `<figcaption class="muted">${esc(p.caption)}</figcaption>` : ''}</figure>`);
  },
  video: (b, ctx) => {
    const p = b.props;
    const f = fileOf(ctx, p.video);
    if (!f && !ctx.editing) return '';
    const v = f ? `<video class="video" controls playsinline preload="metadata" src="${ctx.url(f.id)}" data-file="${esc(f.id)}"></video>` : '<div class="placeholder">Drop an MP4 video here</div>';
    return wrap(ctx, b, '', `<figure class="figure">${v}${p.caption ? `<figcaption class="muted">${esc(p.caption)}</figcaption>` : ''}</figure>`);
  },
  cta: (b, ctx) => {
    const p = b.props;
    const { mail, book, first } = links(ctx, ctx.title);
    return wrap(ctx, b, '', `<div class="cta">${p.title ? `<h2 class="h small">${esc(p.title)}</h2>` : ''}${p.text ? `<div class="prose">${paras(p.text)}</div>` : ''}
      <div class="actions">${p.email !== false && mail ? `<a class="btn" href="${mail}">${esc(word('cta', p, 'email_text', ctx))}</a>` : ''}${p.book !== false && book ? `<a class="btn" href="${esc(book)}" target="_blank" rel="noopener">${esc(word('cta', p, 'book_text', ctx))}</a>` : ''}</div></div>`);
  },
  section: (b, ctx) => `${open(ctx, b)}<div class="wrap"><div class="nest stack">${kids(b.props.content, ctx)}</div></div></section>`,
  row: (b, ctx) => {
    const p = b.props;
    const cols = Array.from({ length: columnCount(p) }, (_, i) => `<div class="col nest">${kids(p[`col${i + 1}`], ctx)}</div>`).join('');
    return `${open(ctx, b)}<div class="wrap"><div class="${rowClass(p)}">${cols}</div></div></section>`;
  },
  grid: (b, ctx) => `${open(ctx, b)}<div class="wrap"><div class="${gridClass(b.props)} nest">${kids(b.props.items, ctx)}</div></div></section>`,
  flex: (b, ctx) => `${open(ctx, b)}<div class="wrap"><div class="${flexClass(b.props)} nest">${kids(b.props.items, ctx)}</div></div></section>`,
  heading: (b, ctx) => {
    const p = b.props;
    const h = ['h1', 'h2', 'h3', 'h4'].includes(p.level) ? p.level : 'h2';
    return wrap(ctx, b, '', `<${h} class="hd hd-${esc(p.size || 'm')}">${p.label ? `<span class="kicker">${esc(p.label)}</span>` : ''}${esc(p.text || '')}</${h}>`);
  },
  rich_text: (b, ctx) => wrap(ctx, b, '', `<div class="prose rich">${cleanRich(b.props.body || '')}</div>`),
  button: (b, ctx) => {
    const p = b.props;
    const { mail, book } = links(ctx, ctx.title);
    const f = p.to === 'file' ? fileOf(ctx, p.file) : null;
    const href = { book, email: mail, price: priceLink(ctx), url: p.url || '', file: f ? ctx.url(f.id, 'view') : '' }[p.to || 'book'] || '';
    const ext = p.to === 'book' || p.to === 'url';
    const cls = `btn ${p.style === 'secondary' ? '' : p.style === 'ghost' ? 'ghost-ink' : 'primary'}${p.size === 'l' ? ' big' : ''}`;
    const text = esc(p.text || 'Button');
    const why = { book: 'Add a booking link in Page settings', email: 'Add a contact email in Page settings', url: 'Add a web address in Settings', file: 'Choose a PDF in Settings', price: 'Add a Price or Price options block to the page' }[p.to || 'book'];
    if (!href && !ctx.editing) return '';
    return wrap(ctx, b, '', `<div class="btn-row">${href ? `<a class="${cls}" href="${esc(href)}"${ext ? ' target="_blank" rel="noopener"' : ''}${f ? ` data-file="${esc(f.id)}"` : ''}>${text}</a>` : `<span class="${cls} off" title="${esc(why)}">${text}</span><span class="ed-why">${esc(why)}</span>`}</div>`);
  },
  list: (b, ctx) => {
    const p = b.props;
    const tag = p.marker === 'number' ? 'ol' : 'ul';
    return wrap(ctx, b, '', `<${tag} class="list m-${esc(p.marker || 'check')}">${(p.items || []).map((x) => `<li>${esc(x.text || '')}</li>`).join('')}</${tag}>`);
  },
  card: (b, ctx) => {
    const p = b.props;
    return wrap(ctx, b, '', `<div class="card-el ${esc(p.style || 'shadow')}">${p.image ? img(ctx, p.image, '', 'card-img') : ''}<div class="card-body">${p.title ? `<h3>${esc(p.title)}</h3>` : ''}${p.text ? `<div class="prose">${paras(p.text)}</div>` : ''}${p.url && p.link_text ? `<a class="card-link" href="${esc(p.url)}" target="_blank" rel="noopener">${esc(p.link_text)} →</a>` : ''}</div></div>`);
  },
  divider: (b, ctx) => wrap(ctx, b, '', '<hr class="divider">'),
  feature_split: (b, ctx) => {
    const p = b.props;
    const feats = (p.features || []).map((x) => `<li><strong>${esc(x.title || '')}</strong>${x.text ? `<span>${esc(x.text)}</span>` : ''}</li>`).join('');
    const media = img(ctx, p.image, p.image_alt);
    return wrap(ctx, b, '', `<div class="split ${p.side === 'left' ? 'media-left' : 'media-right'}${media ? '' : ' no-media'}"><div class="split-text">${secHead(p)}${feats ? `<ul class="feat-list">${feats}</ul>` : ''}</div>${media ? `<div class="split-media">${media}</div>` : ''}</div>`);
  },
  bento: (b, ctx) => {
    const p = b.props;
    const tiles = (p.tiles || []).map((t) => `<div class="tile${t.image ? ' has-img' : ''}">${t.image ? img(ctx, t.image, '', 'tile-img') : ''}<div class="tile-body">${t.title ? `<h3>${esc(t.title)}</h3>` : ''}${t.text ? `<p>${esc(t.text)}</p>` : ''}</div></div>`).join('');
    return wrap(ctx, b, '', `${secHead(p)}<div class="bento n-${(p.tiles || []).length}">${tiles}</div>`);
  },
  feature_grid: (b, ctx) => {
    const p = b.props;
    return wrap(ctx, b, '', `${secHead(p)}<div class="fgrid c-${esc(p.columns || '3')}">${(p.items || []).map((x) => `<div class="fcard"><h3>${esc(x.title || '')}</h3>${x.text ? `<p>${esc(x.text)}</p>` : ''}</div>`).join('')}</div>`);
  },
  stats: (b, ctx) => {
    const p = b.props;
    return wrap(ctx, b, '', `${secHead(p)}<dl class="stats n-${(p.items || []).length}">${(p.items || []).map((x) => `<div><dt>${esc(x.value || '')}</dt><dd>${esc(x.label || '')}</dd></div>`).join('')}</dl>`);
  },
  logos: (b, ctx) => {
    const p = b.props;
    const items = (p.items || []).map((x) => { const f = fileOf(ctx, x.image); return f ? imgTag(ctx, f, x.name) : `<span class="logo-name">${esc(x.name || '')}</span>`; }).join('');
    return wrap(ctx, b, '', `${p.title ? `<p class="logos-title">${esc(p.title)}</p>` : ''}<div class="logos${p.grey === false ? '' : ' grey'}">${items}</div>`);
  },
  spacer: (b) => `<div class="blk-spacer ${esc(b.props.size || 'medium')}" aria-hidden="true"></div>`,
};

export function renderBlock(b, ctx) {
  const r = RENDER[b.type];
  return r ? r(b, ctx) : '';
}

// Links in the top bar to the blocks marked for it, in page order: each
// one's own text, else the page's wording for Price, People, Files and
// Questions, else its title. A text already linked isn't linked again.
const NAV_WORD = { price: 'nav_price', options: 'nav_price', people: 'nav_people', files: 'nav_files', faq: 'nav_faq' };
function navOf(page, ctx) {
  const root = (page.root && page.root.props) || {};
  const out = [];
  const seen = new Set();
  const walk = (list) => (list || []).forEach((b) => {
    if (!b || !b.props) return;
    const on = !NAV_NONE.has(b.type) && (b.props.nav === undefined ? NAV_ON.has(b.type) : b.props.nav === true);
    if (on) {
      const p = b.props;
      const text = (String(p.nav_text || '').trim() || (NAV_WORD[b.type] ? word('root', root, NAV_WORD[b.type], ctx) : String(p.title || p.label || p.headline || p.text || (BLOCKS[b.type] || {}).label || '').trim())).slice(0, 40);
      const href = b.type === 'price' ? '#price' : b.type === 'files' ? '#files' : `#b-${p.id}`;
      if (text && !seen.has(text.toLowerCase())) { seen.add(text.toLowerCase()); out.push(`<a href="${esc(href)}">${esc(text)}</a>`); }
    }
    for (const k of SLOTS[b.type] || []) walk(b.props[k]);
  });
  walk(page.content);
  return out.join('');
}

// Every block's id and a short label, for activity.
export const labels = (page) => Object.fromEntries((page.content || []).map((b) => [b.props.id, b.props.title || b.props.headline || b.props.text || (BLOCKS[b.type] || {}).label || b.type]));

// The customer's choice of colours: auto (the device), light or dark.
const THEME_ICON = {
  auto: '<path d="M12 3a9 9 0 1 0 0 18z" fill="currentColor"/><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="1.8"/>',
  light: '<circle cx="12" cy="12" r="4" fill="none" stroke="currentColor" stroke-width="1.8"/><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  dark: '<path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>',
};
const themeSwitch = () => `<div class="theme-switch" role="group" aria-label="Colours">${[['auto', 'Auto'], ['light', 'Light'], ['dark', 'Dark']].map(([v, name]) => `<button type="button" data-theme-pick="${v}" aria-pressed="false" title="${v === 'auto' ? 'Colours: follow my device' : `Colours: ${name.toLowerCase()}`}"><svg viewBox="0 0 24 24" aria-hidden="true">${THEME_ICON[v]}</svg><span class="sr">${name}</span></button>`).join('')}</div>`;

// The bar at the top: logo, names, links to parts of the page, and (for
// customers) the colours switch and Invite a colleague.
export function renderTop(page, ctx) {
  return `<header class="top">
  <div class="brand"><img class="logo" id="brand-logo" alt="" hidden><span class="names"><span class="seller">${esc(ctx.seller)}</span> <span class="muted">for</span> <strong>${esc(ctx.company)}</strong></span></div>
  <nav aria-label="Sections">${navOf(page, ctx)}</nav>
  <div class="top-tools">${ctx.editing ? '' : themeSwitch()}${ctx.invite ? '<button type="button" class="top-invite" id="invite-open">Invite a colleague</button>' : ''}</div>
</header>`;
}

// The first Price options block on a page, nested ones included.
function firstOptions(list) {
  for (const b of list || []) {
    if (b.type === 'options') return b;
    for (const k of SLOTS[b.type] || []) { const hit = firstOptions(b.props && b.props[k]); if (hit) return hit; }
  }
  return null;
}

// The sticky bar at the bottom with the total and buttons, when on. With a
// Price options block the customer can accept, its main button is Accept
// and sign (Continue signing while a signature is pending), and Email is
// secondary.
export function renderBar(page, ctx) {
  const root = (page.root && page.root.props) || {};
  if (root.bar === false) return '';
  const o = firstOptions(page.content);
  const d = ctx.deal;
  // With price options and no total typed in, the bar starts at the
  // recommended option's price (or what the customer accepted).
  const barPick = !root.bar_total && o ? priceOf(o.props, d ? d.option : defaultOption(o.props), d ? d.addons : [], d ? d.quantity : undefined) : null;
  const optTotal = barPick ? moneyText(withTax(barPick.total, taxOf(barPick.lines, ctx.tax)), o.props.currency || '') : '';
  const off = ctx.preview || ctx.editing;
  const main = !o ? ''
    : d && d.status === 'signing' && !d.countersigning && !d.finishing && d.signing_url && !off ? `<a class="btn primary" href="${esc(d.signing_url)}">Continue signing</a>`
    : off || (ctx.acceptable && (!ctx.signable || ctx.signable(o.props))) ? `<button type="button" class="btn primary" data-accept-bar="${esc(o.props.id)}"${off ? ' disabled title="Customers accept from the room"' : ''}>${esc(word('options', o.props, 'accept_text', ctx))}</button>`
    : '';
  const { mail, book } = links(ctx, ctx.title);
  return `<div class="bar-bottom">
    <span>${root.bar_total || (ctx.types && ctx.types.has('options')) ? `<span class="muted-on-dark">${esc(word('root', root, 'bar_label', ctx))}</span> <strong class="bar-total">${esc(root.bar_total || optTotal)}</strong>` : `<strong>${esc(ctx.title || '')}</strong>`}</span>
    <span class="bar-actions">${book ? `<a class="btn ghost" href="${esc(book)}" target="_blank" rel="noopener">${esc(word('root', root, 'bar_book_text', ctx))}</a>` : ''}${mail ? `<a class="btn ${main ? 'ghost' : 'primary'}" href="${mail}">${esc(word('root', root, 'bar_email_text', ctx))}</a>` : ''}${main}</span>
  </div>`;
}

export const PRIVACY = 'We see which parts of this page are read, where people click and how far they scroll, to help answer questions. Nothing you type is recorded.';

// What blocks need to render, from the page and the room around it.
// `editing` shows prompts (empty image spots, buttons with nowhere to go)
// that the customer's page leaves out.
export function contextFor(page, { seller = '', company = '', title = '', people = [], files = [], url = () => '#', newNotes = [], editing = false, preview = false, codeUrl = null, bookUrl = '', plan = null, planEditable = false, deal = null, acceptable = false, tax = null } = {}) {
  const types = new Set();
  let priceHref = '';
  const walk = (list) => (list || []).forEach((b) => {
    types.add(b.type);
    if (!priceHref && b.type === 'price') priceHref = '#price';
    if (!priceHref && b.type === 'options' && b.props && b.props.id) priceHref = `#b-${b.props.id}`;
    for (const k of SLOTS[b.type] || []) walk(b.props && b.props[k]);
  });
  walk(page.content);
  return { seller, company, title, people, files, url, newNotes, editing, preview, types, priceHref, codeUrl, bookUrl, plan, planEditable, deal, acceptable, tax, contact: contactOf((page.root && page.root.props) || {}) };
}
