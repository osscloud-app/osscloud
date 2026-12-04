#!/usr/bin/env python3
"""Check the repo's cross-references (CI runs this; read-only).

1. No "§N" section references.
2. Markdown links to repo files: the file exists and its #anchor is a
   heading there (GitHub's anchor rules).
3. "docs/<name>.md" mentions in any tracked file: the file exists, or is
   ignored by .gitignore.

Exit 1 with one line per broken reference.
"""
import re
import subprocess
import sys
import unicodedata
from pathlib import Path

ROOT = Path(subprocess.check_output(["git", "rev-parse", "--show-toplevel"], text=True).strip())
TEXT = re.compile(r"\.(md|sh|py|js|mjs|json|ya?ml|html|css|sql|conf|cgi|toml|example|env|list|timer|service|patch|tsv)$|(^|/)(Caddyfile|Dockerfile|\.gitignore|\.env\.example)$")


def tracked():
    out = subprocess.check_output(["git", "ls-files", "-z"], cwd=ROOT, text=True)
    return [p for p in out.split("\0") if p and TEXT.search(p) and (ROOT / p).is_file()]


def slug(heading):
    """GitHub's heading anchor: lower case, drop punctuation, spaces to '-'."""
    h = heading.strip().lower()
    h = re.sub(r"<[^>]+>", "", h)
    out = []
    for ch in h:
        cat = unicodedata.category(ch)
        if ch in " -":
            out.append("-" if ch == " " else ch)
        elif ch == "_" or cat[0] in "LN":
            out.append(ch)
        # everything else (punctuation, symbols, emoji) is dropped
    return "".join(out)


def anchors(path):
    seen, result = {}, set()
    in_code = False
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.startswith("```"):
            in_code = not in_code
        if in_code:
            continue
        m = re.match(r"#{1,6}\s+(.*?)\s*#*\s*$", line)
        if not m:
            continue
        s = slug(m.group(1))
        n = seen.get(s, 0)
        seen[s] = n + 1
        result.add(s if n == 0 else f"{s}-{n}")
    return result


def ignored(rel):
    return subprocess.run(["git", "check-ignore", "-q", rel], cwd=ROOT).returncode == 0


def main():
    errors = []
    files = tracked()
    anchor_cache = {}

    for rel in files:
        text = (ROOT / rel).read_text(encoding="utf-8", errors="replace")
        for no, line in enumerate(text.splitlines(), 1):
            # 1. section numbers
            for m in re.finditer(r"§\s?\d+(\.\d+)?", line):
                errors.append(f"{rel}:{no}: {m.group(0)}: a section reference with nothing to point to")

            # 2. markdown links (only in .md files)
            if rel.endswith(".md"):
                for m in re.finditer(r"\]\(([^)\s]+)\)", line):
                    target = m.group(1)
                    if re.match(r"[a-z]+:", target) or target.startswith("/"):
                        continue
                    path_part, _, anchor = target.partition("#")
                    dest = (ROOT / rel).parent / path_part if path_part else ROOT / rel
                    dest = dest.resolve()
                    try:
                        dest_rel = str(dest.relative_to(ROOT))
                    except ValueError:
                        errors.append(f"{rel}:{no}: link leaves the repo: {target}")
                        continue
                    if not dest.exists():
                        if not ignored(dest_rel):
                            errors.append(f"{rel}:{no}: link to a missing file: {target}")
                        continue
                    if anchor and dest.suffix == ".md":
                        if dest not in anchor_cache:
                            anchor_cache[dest] = anchors(dest)
                        if anchor not in anchor_cache[dest]:
                            errors.append(f"{rel}:{no}: no heading for #{anchor} in {dest_rel}")

            # 3. docs/<name>.md mentioned in any file
            for m in re.finditer(r"(?<![\w./-])docs/([A-Za-z0-9_-]+\.md)\b", line):
                target = f"docs/{m.group(1)}"
                if not (ROOT / target).exists() and not ignored(target):
                    errors.append(f"{rel}:{no}: mentions {target}, which doesn't exist")

    for e in errors:
        print(e)
    print(f"{len(files)} files checked, {len(errors)} broken references", file=sys.stderr)
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
