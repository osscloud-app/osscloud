#!/bin/sh
# Brands TryPost's emails as the workspace's: the header shows the company's
# logo (/.oss-brand/logo.png) with its name, and the footer keeps only
# "Manage notifications". Each view is changed only when its original is
# exactly the one listed in mail.sha256; otherwise it is left as TryPost
# ships it and an ERROR line says so. In the mail texts of every language,
# "TryPost" becomes "Social".
#
#   mail.sh [app dir] [folder for the originals] [folder with this script's files]
# The company's name comes from OSS_COMPANY_NAME (else APP_NAME).
set -eu

app=${1:-/var/www/html}
keep=${2:-/usr/local/share/oss/mail}
here=${3:-/opt/oss/prompts}
mkdir -p "$keep"

# The name as a Blade string: no braces or backslashes, quotes escaped.
name=$(printf '%s' "${OSS_COMPANY_NAME:-${APP_NAME:-Social}}" | tr -d '{}\\' | sed "s/'/\\\\'/g")
[ -n "$name" ] || name=Social
export OSS_MAIL_NAME="$name"

brand() {
  awk '
    # Every copy of a literal text replaced.
    function swap(s, from, to,    out, k) {
      out = ""
      while ((k = index(s, from)) > 0) { out = out substr(s, 1, k - 1) to; s = substr(s, k + length(from)) }
      return out s
    }
    { l[NR] = $0 }
    END {
      q = sprintf("%c", 39)
      logo = "url(" q "/.oss-brand/logo.png" q ")"
      for (i = 1; i <= NR; i++) {
        # <p> + "Sent by the TryPost team" + </p>
        if (index(l[i], "<p") && index(l[i + 1], "mail.layout.tagline")) { i += 2; continue }
        # <p> + the TryPost copyright + </p>
        if (index(l[i], "<p") && index(l[i + 1], "TryPost.it")) { i += 2; continue }
        # The row of TryPost social icons
        if (index(l[i], "<table") && index(l[i], "margin-top: 12px")) {
          j = i; block = ""
          while (j <= NR && !index(l[j], "</table>")) { block = block l[j]; j++ }
          if (index(block, "emails/social/")) { i = j; continue }
        }
        s = l[i]
        s = swap(s, "asset(" q "/images/emails/logo-header.png" q ")", logo)
        s = swap(s, "asset(" q "images/emails/logo-header.png" q ")", logo)
        s = swap(s, "href=\"https://trypost.it\"", "href=\"{{ url(" q "/" q ") }}\"")
        s = swap(s, "alt=\"TryPost\"", "alt=\"{{ " q ENVIRON["OSS_MAIL_NAME"] q " }}\"")
        print s
      }
    }' "$1"
}

ok=0 n=0
for file in "$app"/resources/views/mail/*.blade.php; do
  [ -f "$file" ] || continue
  view=$(basename "$file")
  saved="$keep/$view"
  [ -f "$saved" ] || cp "$file" "$saved"
  want=$(grep " $view\$" "$here/mail.sha256" | cut -d' ' -f1)
  got=$(sha256sum "$saved" | cut -d' ' -f1)
  if [ -z "$want" ] || [ "$want" != "$got" ]; then
    cp "$saved" "$file"
    echo "ERROR: TryPost's mail/$view isn't the version stack/social/mail.sha256 lists: it keeps TryPost's own header and footer until stack/social is updated for this TryPost version." >&2
    ok=1; continue
  fi
  brand "$saved" > "$file.oss"
  if grep -qE 'TryPost|trypost|emails/social/|logo-header' "$file.oss"; then
    rm -f "$file.oss"; cp "$saved" "$file"
    echo "ERROR: mail/$view still names TryPost after branding: it keeps TryPost's own header and footer." >&2
    ok=1; continue
  fi
  mv "$file.oss" "$file"
  n=$((n + 1))
done

for file in "$app"/lang/*/mail.php; do
  [ -f "$file" ] || continue
  saved="$keep/lang_$(basename "$(dirname "$file")")_mail.php"
  [ -f "$saved" ] || cp "$file" "$saved"
  sed 's/TryPost/Social/g' "$saved" > "$file"
done

[ "$ok" = 0 ] && echo "emails branded as $name ($n views)"
exit 0
