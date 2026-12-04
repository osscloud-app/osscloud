// The built-in room templates: a name, a line about it, and the blocks a new
// room starts with. {company} and {first} in text become the customer's
// company and the room owner's first name.

import { newId } from './blocks.mjs';

export const BUILT_IN = [
  {
    id: 'proposal',
    name: 'Proposal',
    about: 'The full room: your note, key facts, why it fits, the price, people, files and questions.',
    blocks: [
      ['hero', { eyebrow: 'Proposal', headline: 'Our proposal for {company}', intro: 'Thanks for your time this week. Everything we talked about is here: the plan, the price and the files your team asked for.', side: 'contact', button: 'price', style: 'dark' }],
      ['facts', { items: [{ label: 'Start', value: 'Next month' }, { label: 'Length', value: '12 weeks' }, { label: 'People', value: '25' }] }],
      ['next_step', { label: 'Next step', text: 'Review the proposal with your team', who: '{company}' }],
      ['quote', { label: 'You said', quote: 'What the customer told you they need, in their words.', by: 'Name, role', style: 'light' }],
      ['steps', { label: "So we'll", title: 'What we will do', items: [{ text: 'First step of the plan' }, { text: 'Second step' }, { text: 'Third step' }], style: 'dark' }],
      ['price', { label: 'Your investment', title: 'The price', lines: [{ item: 'Main item', detail: 'What it includes', amount: '$0' }], total: '$0', actions: true }],
      ['people', { label: 'People', title: "Who's involved", customers: true }],
      ['files', { label: 'Files', title: 'Everything your team asked for', note: 'All PDFs. They open right here, or download.', group: 'all' }],
      ['faq', { label: 'Questions', title: 'Questions people ask', items: [{ q: 'How long does it take to start?', a: 'Usually two weeks from the signed order.' }] }],
    ],
  },
  {
    id: 'quick-quote',
    name: 'Quick quote',
    about: 'A short room: a headline, the price and a way to say yes.',
    blocks: [
      ['hero', { eyebrow: 'Quote', headline: 'Your quote, {company}', intro: 'Here is the price we talked about. Any questions, just reply.', side: 'contact', button: 'price', style: 'dark' }],
      ['price', { label: 'Your quote', title: 'The price', lines: [{ item: 'Item', amount: '$0' }], total: '$0', actions: true }],
      ['cta', { title: 'Ready to go ahead?', text: 'Tell {first} and we will send the order to sign.', email: true, book: true }],
    ],
  },
  {
    id: 'demo-follow-up',
    name: 'Demo follow-up',
    about: 'After a demo: the recording or intro video, what you covered, how it helps and the next step.',
    blocks: [
      ['hero', { eyebrow: 'After our demo', headline: 'What we showed {company}', intro: 'Thanks for joining. A quick recap, the slides and what happens next.', side: 'contact', button: 'book', style: 'dark' }],
      ['text', { label: 'Recap', title: 'What we covered', body: 'A short summary of the demo.\n\nThe parts your team liked most.' }],
      ['columns', { items: [{ title: 'Your goals', body: 'What you want to change.' }, { title: 'How we help', body: 'How the product does it.' }] }],
      ['files', { label: 'Files', title: 'The slides and more', group: 'all' }],
      ['next_step', { label: 'Next step', text: 'A second call with your team', who: '{first}' }],
      ['cta', { title: 'Questions after the demo?', text: 'Book a time with {first}, or send an email.', email: true, book: true }],
    ],
  },
  {
    id: 'renewal',
    name: 'Renewal',
    about: 'For a renewal: the year in numbers, a quote from the customer and next year’s price.',
    blocks: [
      ['hero', { eyebrow: 'Renewal', headline: 'Your next year with us, {company}', intro: 'A look back at this year, and the plan and price for the next one.', side: 'contact', button: 'price', style: 'dark' }],
      ['facts', { items: [{ label: 'This year', value: '0 people' }, { label: 'Used', value: '0%' }, { label: 'Renews', value: 'Date' }] }],
      ['quote', { label: 'From your team', quote: 'Something good your team said this year.', by: 'Name, role', style: 'accent' }],
      ['price', { label: 'Next year', title: 'The renewal price', lines: [{ item: 'Renewal', detail: '12 months', amount: '$0' }], total: '$0', actions: true }],
      ['cta', { title: 'Renew for another year', text: 'Tell {first}, and we will send the renewal to sign.', email: true, book: true }],
    ],
  },
  {
    id: 'onboarding',
    name: 'Onboarding plan',
    about: 'After the sale: the steps to get started, who does what, files and questions.',
    blocks: [
      ['hero', { eyebrow: 'Welcome', headline: 'Getting {company} started', intro: 'Here is the plan for the first weeks, and who to ask.', side: 'contact', button: 'book', style: 'accent' }],
      ['steps', { label: 'The plan', title: 'Your first weeks', items: [{ text: 'Week 1: kick-off call' }, { text: 'Week 2: set-up' }, { text: 'Week 3: first results' }], style: 'light' }],
      ['people', { label: 'People', title: 'Who does what', customers: true }],
      ['files', { label: 'Files', title: 'Guides and checklists', group: 'all' }],
      ['faq', { label: 'Questions', title: 'Questions people ask', items: [{ q: 'Who do we call if something is wrong?', a: '{first}, any working day.' }] }],
    ],
  },
  {
    id: 'modern',
    name: 'Modern proposal',
    about: 'A full-width page: features beside a picture, highlights, numbers, the plan as cards, the price and questions.',
    blocks: [
      ['hero', { eyebrow: 'Proposal', headline: 'A better way forward for {company}', intro: 'Thanks for your time. Here is what we heard, what we will do and what it costs.', side: 'contact', button: 'price', style: 'dark' }],
      ['feature_split', { look: { space: 'l' }, label: 'What you told us', title: 'Built around your goals', intro: 'The two or three things that matter most to your team.', features: [{ title: 'First goal', text: 'How we meet it.' }, { title: 'Second goal', text: 'How we meet it.' }, { title: 'Third goal', text: 'How we meet it.' }], side: 'right' }],
      ['bento', { look: { bg: 'soft', space: 'l' }, title: 'What you get', tiles: [{ title: 'The main thing', text: 'The biggest change for {company}.' }, { title: 'Second', text: 'A short line.' }, { title: 'Third', text: 'A short line.' }, { title: 'Fourth', text: 'A short line.' }] }],
      ['stats', { look: { bg: 'dark', space: 'l' }, items: [{ value: '0%', label: 'a result customers see' }, { value: '0 weeks', label: 'to get started' }, { value: '0', label: 'another number that matters' }] }],
      ['steps', { look: { space: 'l' }, label: 'The plan', title: 'How we get there', layout: 'cards', style: 'light', items: [{ text: 'Kick-off', detail: 'Week 1' }, { text: 'Set-up', detail: 'Weeks 2–3' }, { text: 'Live', detail: 'Week 4' }] }],
      ['price', { label: 'Your investment', title: 'The price', lines: [{ item: 'Main item', detail: 'What it includes', amount: '$0' }], total: '$0', actions: true }],
      ['faq', { label: 'Questions', title: 'Questions people ask', items: [{ q: 'How soon can we start?', a: 'Usually within two weeks of the signed order.' }] }],
      ['cta', { title: 'Ready when you are', text: 'Tell {first} and we will send the order to sign.', email: true, book: true }],
    ],
  },
  {
    id: 'blank',
    name: 'Blank',
    about: 'Only a headline. Build the rest yourself.',
    blocks: [
      ['hero', { headline: 'For {company}', side: 'contact', button: 'none', style: 'dark' }],
    ],
  },
];

const fill = (v, words) => {
  if (typeof v === 'string') return v.replace(/\{(company|first)\}/g, (_, k) => words[k]);
  if (Array.isArray(v)) return v.map((x) => fill(x, words));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x, words)]));
  return v;
};

// A new page from a list of [type, props] blocks (a built-in template) or a
// saved page (a team template), with fresh block ids and the owner as contact.
export function pageFrom(tpl, { owner = {}, company = '' } = {}) {
  const words = { company: company || 'you', first: String(owner.name || 'us').split(/\s+/)[0] };
  const blocks = tpl.blocks
    ? tpl.blocks.map(([type, props]) => ({ type, props }))
    : (tpl.page && tpl.page.content) || [];
  const root = (tpl.page && tpl.page.root && tpl.page.root.props) || {};
  return {
    root: { props: { ...root, contact_name: root.contact_name || owner.name, contact_email: root.contact_email || owner.email, bar: root.bar !== false } },
    content: blocks.map((b) => ({ type: b.type, props: { ...fill(b.props, words), id: newId(b.type) } })),
  };
}

// The Support tab of an onboarding room: how the customer gets help.
export const SUPPORT = {
  id: 'support', name: 'Support',
  blocks: [
    ['hero', { eyebrow: 'Support', headline: 'Help for {company}, when you need it', intro: 'The team that set you up is here for your questions, big or small.', side: 'contact', button: 'book', style: 'accent' }],
    ['feature_grid', { label: 'Getting help', title: 'How to reach us', columns: '3', items: [
      { title: 'Message us', text: 'Use the chat on this page any time. The team answers on business days.' },
      { title: 'Book a call', text: 'Pick a time that suits you with Book a call in the bar at the bottom.' },
      { title: 'Something urgent?', text: 'Book the first free call and say so in the chat, so the right person is ready.' },
    ] }],
    ['steps', { label: 'How it works', title: 'When you ask for help', layout: 'cards', style: 'light', items: [
      { text: 'You ask', detail: 'In the chat or on a call, whichever is easiest.' },
      { text: 'The right person picks it up', detail: 'Someone who knows your set-up.' },
      { text: 'You get the answer', detail: 'Here in the room, and by email when you have left.' },
    ] }],
    ['people', { label: 'Your team', title: 'Who to ask', customers: false }],
    ['faq', { label: 'Questions', title: 'Common questions', items: [
      { q: 'Who do I contact for help?', a: 'Use the chat on this page; the team sees it straight away.' },
      { q: 'How do I add more people?', a: 'Use Invite a colleague at the top of this page, or tell us in the chat.' },
      { q: 'Where is our signed agreement?', a: 'On the Proposal tab of this room, with a link to download the signed copy.' },
      { q: 'Can we change what we have?', a: 'Yes. Tell us in the chat what you need, and we will set it up with you.' },
    ] }],
    ['cta', { title: 'Still stuck?', text: 'Book a call with {first} and we will sort it out together.', book: true, email: true }],
  ],
};

// The Support page's wording when the help desk takes questions (Ask
// support at the bottom of the tab).
export function supportWithHelpdesk(page) {
  for (const b of (page && page.content) || []) {
    if (b.type === 'text' && b.props.title === 'How to reach us') b.props.body = 'Ask the support team with the form at the bottom of this tab: answers show here and come to you by email.\n\nFor anything urgent, book a call from the bar at the bottom.';
    if (b.type === 'feature_grid' && b.props.title === 'How to reach us' && b.props.items && b.props.items[0] && b.props.items[0].title === 'Message us') b.props.items[0] = { title: 'Ask support', text: 'Use the form at the bottom of this tab: answers show here and come to you by email.' };
    if (b.type === 'steps' && b.props.title === 'When you ask for help' && b.props.items && b.props.items[0] && b.props.items[0].text === 'You ask') b.props.items[0] = { ...b.props.items[0], detail: 'With Ask support at the bottom of this tab, or in the chat.' };
  }
  return page;
}
