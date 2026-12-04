// App icons, shared by the launcher (app.js) and the People page (people.js).
// Drawn for the launcher (24×24, 2px strokes, Font Awesome-like weight).
// Keyed by app id, or by an `icon` field in
// apps.json; apps without one show their two-letter glyph.
'use strict';

const APP_ICONS = {
  crm: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.8-3.6 3.4-5.5 6.5-5.5s5.7 1.9 6.5 5.5"/><path d="M15.5 4.6a3.5 3.5 0 0 1 0 6.8M18 14.9c1.8.7 3.1 2.4 3.5 5.1"/>',
  chat: '<path d="M3 6a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H9l-4 3.5V14H5a2 2 0 0 1-2-2z"/><path d="M17 9h2a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-.5v3L15 18h-4a2 2 0 0 1-2-1.6"/>',
  booking: '<rect x="3" y="5" width="18" height="16" rx="2.5"/><path d="M3 10h18M8 3v4M16 3v4M8.8 15.3l2.2 2.2 4.2-4.3"/>',
  sign: '<path d="M14.5 4.5l5 5L9.2 19.8 4 20.5l.7-5.2z"/><path d="M12.5 6.5l5 5M14 20.5h7"/>',
  invoice: '<path d="M6 3h12v18l-3-1.8-3 1.8-3-1.8L6 21z"/><path d="M9 8h6M9 12h6M9 16h3.5"/>',
  pm: '<rect x="3" y="3.5" width="5" height="12" rx="1.5"/><rect x="9.5" y="3.5" width="5" height="17" rx="1.5"/><rect x="16" y="3.5" width="5" height="8" rx="1.5"/>',
  marketing: '<path d="M3 10.2v3.6a1 1 0 0 0 1 1h3.2L15 20V4L7.2 9.2H4a1 1 0 0 0-1 1z"/><path d="M18.5 8.8a4.6 4.6 0 0 1 0 6.4M7.4 15l1.4 4.6"/>',
  vault: '<circle cx="8" cy="15.5" r="4.5"/><path d="M11.2 12.3L20 3.5M17.2 6.3l2.5 2.5M14.6 8.9l2 2"/>',
  flows: '<rect x="3" y="3" width="7" height="7" rx="1.8"/><rect x="14" y="14" width="7" height="7" rx="1.8"/><path d="M6.5 10v2.6a2 2 0 0 0 2 2H14M11.8 12.4l2.2 2.2-2.2 2.2"/>',
  notetaker: '<rect x="8.5" y="2.5" width="7" height="12" rx="3.5"/><path d="M5 11.5a7 7 0 0 0 14 0M12 18.5v3M8.5 21.5h7"/>',
  phone: '<path d="M5 3.5h3.5l2 5-2.5 1.6a11.5 11.5 0 0 0 5.9 5.9l1.6-2.5 5 2v3.5a2 2 0 0 1-2 2A17 17 0 0 1 3 5.5a2 2 0 0 1 2-2z"/>',
  social: '<circle cx="18" cy="5.5" r="2.8"/><circle cx="6" cy="12" r="2.8"/><circle cx="18" cy="18.5" r="2.8"/><path d="M8.5 10.7l7-3.9M8.5 13.3l7 3.9"/>',
  status: '<path d="M3 12h4l2.5-6 4 12 2.5-6H21"/>',
  tables: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M3 9.5h18M3 14.8h18M9.5 9.5V20"/>',
  links: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  rooms: '<path d="M6.5 21V4.5a1.5 1.5 0 0 1 1.5-1.5h8a1.5 1.5 0 0 1 1.5 1.5V21"/><path d="M3.5 21h17"/><circle cx="14.5" cy="12.5" r="1"/>',
  helpdesk: '<path d="M4 13.5V12a8 8 0 0 1 16 0v1.5"/><rect x="3" y="13" width="4" height="6" rx="1.5"/><rect x="17" y="13" width="4" height="6" rx="1.5"/><path d="M19 19c0 1.4-1.6 2.5-4 2.5h-2"/>',
  people: '<circle cx="10" cy="8" r="3.8"/><path d="M2.8 20.5c.9-3.9 3.7-6 7.2-6s6.3 2.1 7.2 6M19 7.5v6M16 10.5h6"/>',
};
