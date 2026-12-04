// Countries and regions in Mautic's spelling, read from regions.json
// (written by scripts/make-regions.py). Each can be given by its Mautic
// name, its ISO 3166 name or its ISO code, in any case and with or without
// accents, dots or hyphens.

import fs from 'node:fs';

const DATA = JSON.parse(fs.readFileSync(new URL('./regions.json', import.meta.url), 'utf8'));

const fold = (s) => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/\./g, '').replace(/-/g, ' ').trim().replace(/\s+/g, ' ');

// The Mautic name for a country, or undefined when Mautic doesn't list it.
export const countryName = (value) => DATA.countries[fold(value || '')];

// The regions Mautic lists for a country, as fold key -> name, or undefined.
const regionsOf = (country) => DATA.regions[countryName(country) || ''];

// The Mautic name for a region given as a name or code, or null. With a
// country, only that country's regions count; without one, a value that
// matches regions in more than one country is null too.
export function regionName(value, country) {
  const v = fold(value || '');
  if (!v) return null;
  if (country) return (regionsOf(country) || {})[v] || null;
  const hits = new Set(Object.values(DATA.regions).map((r) => r[v]).filter(Boolean));
  return hits.size === 1 ? [...hits][0] : null;
}

// True when the country has regions in Mautic's list, or isn't given.
export const knowsRegions = (country) => !country || Boolean(regionsOf(country));
