// Links the Embed block takes, and the player or viewer address each one
// becomes. Only these sites can be framed in a room (EMBED_HOSTS goes into
// the room pages' frame-src).

export const EMBED_SITES = 'YouTube, Vimeo, Loom, Google Docs, Sheets, Slides and Forms, Google Maps, Figma, Calendly, Miro, Typeform, Airtable and Canva';

export const EMBED_HOSTS = [
  'https://www.youtube-nocookie.com', 'https://player.vimeo.com', 'https://www.loom.com', 'https://docs.google.com',
  'https://www.google.com', 'https://www.figma.com', 'https://calendly.com', 'https://miro.com',
  'https://form.typeform.com', 'https://airtable.com', 'https://www.canva.com',
];

const id = (s) => (/^[A-Za-z0-9_-]{4,128}$/.test(s || '') ? s : '');

// { src, site } for a supported link, or null.
export function embedSrc(link) {
  let u;
  try { u = new URL(String(link || '').trim()); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  const host = u.hostname.replace(/^www\./, '');
  const path = u.pathname.split('/').filter(Boolean);
  if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'youtube-nocookie.com') {
    const v = path[0] === 'watch' ? id(u.searchParams.get('v')) : ['embed', 'shorts', 'live'].includes(path[0]) ? id(path[1]) : '';
    return v ? { src: `https://www.youtube-nocookie.com/embed/${v}`, site: 'YouTube' } : null;
  }
  if (host === 'youtu.be') return id(path[0]) ? { src: `https://www.youtube-nocookie.com/embed/${path[0]}`, site: 'YouTube' } : null;
  if (host === 'vimeo.com' || host === 'player.vimeo.com') {
    const nums = path.filter((p) => /^\d{5,12}$/.test(p));
    if (!nums.length) return null;
    const after = path[path.indexOf(nums[0]) + 1];
    const h = u.searchParams.get('h') || (after && /^[0-9a-f]{6,20}$/.test(after) ? after : '');
    return { src: `https://player.vimeo.com/video/${nums[0]}${h ? `?h=${h}` : ''}`, site: 'Vimeo' };
  }
  if (host === 'loom.com' && ['share', 'embed'].includes(path[0]) && id(path[1])) return { src: `https://www.loom.com/embed/${path[1]}`, site: 'Loom' };
  if (host === 'docs.google.com' && ['document', 'spreadsheets', 'presentation', 'forms'].includes(path[0]) && path[1] === 'd') {
    const kind = path[0];
    const site = { document: 'Google Docs', spreadsheets: 'Google Sheets', presentation: 'Google Slides', forms: 'Google Forms' }[kind];
    if (path[2] === 'e' && id(path[3])) {
      const doc = `https://docs.google.com/${kind}/d/e/${path[3]}`;
      return { src: { document: `${doc}/pub?embedded=true`, spreadsheets: `${doc}/pubhtml?widget=true&headers=false`, presentation: `${doc}/embed`, forms: `${doc}/viewform?embedded=true` }[kind], site };
    }
    return id(path[2]) ? { src: `https://docs.google.com/${kind}/d/${path[2]}/${kind === 'forms' ? 'viewform?embedded=true' : 'preview'}`, site } : null;
  }
  if (host === 'google.com' && path[0] === 'maps' && path[1] === 'embed' && u.searchParams.get('pb')) {
    return { src: `https://www.google.com/maps/embed?pb=${encodeURIComponent(u.searchParams.get('pb'))}`, site: 'Google Maps' };
  }
  if (host === 'figma.com' && ['file', 'design', 'proto', 'board', 'slides'].includes(path[0]) && id(path[1])) {
    return { src: `https://www.figma.com/embed?embed_host=share&url=${encodeURIComponent(u.href)}`, site: 'Figma' };
  }
  if (host === 'calendly.com' && path.length && path.every((p) => /^[A-Za-z0-9_-]{1,80}$/.test(p))) return { src: `https://calendly.com/${path.join('/')}`, site: 'Calendly' };
  if (host === 'miro.com' && path[0] === 'app' && ['board', 'live-embed'].includes(path[1]) && /^[A-Za-z0-9_=-]{4,64}$/.test(path[2] || '')) {
    return { src: `https://miro.com/app/live-embed/${path[2]}/`, site: 'Miro' };
  }
  if (host.endsWith('typeform.com') && path[0] === 'to' && id(path[1])) return { src: `https://form.typeform.com/to/${path[1]}`, site: 'Typeform' };
  if (host === 'airtable.com' && path.length) {
    const rest = path[0] === 'embed' ? path.slice(1) : path;
    return rest.length && rest.every((p) => /^[A-Za-z0-9_-]{2,64}$/.test(p)) ? { src: `https://airtable.com/embed/${rest.join('/')}`, site: 'Airtable' } : null;
  }
  if (host === 'canva.com' && path[0] === 'design' && id(path[1])) {
    const rest = path.slice(2).filter((p) => /^[A-Za-z0-9_-]{1,64}$/.test(p));
    return { src: `https://www.canva.com/design/${path[1]}/${rest.join('/')}${rest.length ? '/' : ''}view?embed`.replace('/view/view?embed', '/view?embed'), site: 'Canva' };
  }
  return null;
}
