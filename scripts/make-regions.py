#!/usr/bin/env python3
"""Write stack/mcp/tools/regions.json: Mautic's countries and regions, each
reachable by its Mautic name, its ISO 3166 name and its ISO code.

    python3 scripts/make-regions.py <mautic regions.json> <mautic countries.json>

Both inputs are in a Mautic image at
/var/www/html/docroot/app/bundles/CoreBundle/Assets/json/. Needs pycountry.
"""
import json
import sys
import unicodedata
from importlib.metadata import version
from pathlib import Path

import pycountry

OUT = Path(__file__).resolve().parent.parent / "stack" / "mcp" / "tools" / "regions.json"
EXTRA_COUNTRY_NAMES = {"uk": "GB"}
MAUTIC_ISO = {
    "Bonaire, Saint Eustatius and Saba": "BQ", "Cape Verde": "CV", "Democratic Republic of the Congo": "CD",
    "East Timor": "TL", "Guinea Bissau": "GW", "Ivory Coast": "CI", "Kosovo": None, "Libya": "LY",
    "Libyan Arab Jamahiriya": "LY", "Palestine": "PS", "Palestinian Territory, Occupied": "PS",
    "Republic of the Congo": "CG", "Virgin Islands (British)": "VG", "Virgin Islands (U.S.)": "VI",
}


def fold(s):
    """Lowercase, no accents, no dots, hyphens as spaces, single spaces: the key every lookup uses."""
    s = unicodedata.normalize("NFD", s)
    s = "".join(ch for ch in s if not 0x300 <= ord(ch) <= 0x36F)
    return " ".join(s.lower().replace(".", "").replace("-", " ").split())


def iso_country(name):
    """The pycountry country for a Mautic country name, or None."""
    if name in MAUTIC_ISO:
        return MAUTIC_ISO[name] and pycountry.countries.get(alpha_2=MAUTIC_ISO[name])
    for c in pycountry.countries:
        for f in ("name", "official_name", "common_name"):
            if fold(getattr(c, f, "") or "") == fold(name):
                return c
    try:
        return pycountry.countries.search_fuzzy(name)[0]
    except LookupError:
        return None


def add(table, key, value, clashes):
    """Sets table[key], or marks the key unusable when two values claim it."""
    if not key or key in clashes:
        return
    if key in table and table[key] != value:
        del table[key]
        clashes.add(key)
        return
    table[key] = value


def region_keys(names, subdivisions):
    """Fold key -> Mautic region name, from the names and matching ISO subdivisions."""
    table, clashes = {}, set()
    for n in names:
        add(table, fold(n), n, clashes)
    by_fold = {fold(n): n for n in names}
    for sub in subdivisions:
        f = fold(sub.name)
        hit = by_fold.get(f)
        if not hit:
            near = [n for k, n in by_fold.items()
                    if k.startswith(f + " ") or f.startswith(k + " ") or f.startswith(k + ",")]
            hit = near[0] if len(near) == 1 else None
        if hit:
            add(table, f, hit, clashes)
            add(table, fold(sub.code.split("-", 1)[1]), hit, clashes)
    return table


def main(regions_path, countries_path):
    regions = json.load(open(regions_path, encoding="utf-8"))
    countries = json.load(open(countries_path, encoding="utf-8"))

    country_keys, clashes, alpha2_to_name = {}, set(), {}
    for name in countries:
        add(country_keys, fold(name), name, clashes)
        c = iso_country(name)
        if not c:
            continue
        alpha2_to_name.setdefault(c.alpha_2, name)
        for f in ("alpha_2", "alpha_3", "name", "official_name", "common_name"):
            add(country_keys, fold(getattr(c, f, "") or ""), name, clashes)
    for alias, alpha2 in EXTRA_COUNTRY_NAMES.items():
        if alpha2 in alpha2_to_name:
            add(country_keys, alias, alpha2_to_name[alpha2], clashes)

    out_regions = {}
    for key, names in regions.items():
        c = iso_country(key)
        country = alpha2_to_name.get(c.alpha_2) if c else None
        country = country or (key if key in countries else None)
        if not country or not names:
            continue
        subs = list(pycountry.subdivisions.get(country_code=c.alpha_2) or []) if c else []
        out_regions[country] = dict(sorted(region_keys(names, subs).items()))

    OUT.write_text(json.dumps({
        "source": "Mautic countries.json and regions.json; ISO 3166 names and codes from pycountry "
                  + version("pycountry"),
        "countries": dict(sorted(country_keys.items())),
        "regions": dict(sorted(out_regions.items())),
    }, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    print(f"{OUT}: {len(country_keys)} country keys, {len(out_regions)} countries with regions")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2])
