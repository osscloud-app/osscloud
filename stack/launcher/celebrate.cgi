#!/bin/sh
# Team celebrations on the launcher home page (CGI, run by busybox httpd in
# the launcher-photos container).
#
#   GET  /celebrate?after=<seq>&since=<time>
#        -> {ok, now, today, live, joins, missed}
#   POST /celebrate?after=<seq> {"action":"press", "kind":"sale|five|cheers|fire"}
#        -> the same, plus {started, seq}
#   POST /celebrate {"action":"note", "id", "note"}
#        -> the same
#
# A press starts a celebration when none started in the last 60 seconds;
# otherwise it joins the live one. live is that celebration, joins are its
# joins after seq `after` (at most 60), missed are the finished ones that
# started after `since` (at most 10, with their last 12 joins). today counts the
# celebrations started today. Celebrations are kept for 24 hours.
#
# Each person may press 4 times a second and 120 times per celebration. Only
# the person who started one may add a note, within 15 seconds.
#
# When CELEBRATE_CHAT_TOKEN and CELEBRATE_CHAT_CHANNEL_ID are set, each
# celebration is posted to that chat channel and the post is edited as notes
# and joins come in (at most every 5 seconds, and once more when it ends).
#
# Only Caddy may call it (X-Launcher-Key). Caddy puts the person's Authentik
# uid in the path (/cgi-bin/celebrate/<uid>) and passes their name.
set -eu
set -f

DIR=${CELEBRATE_DIR:-/data}
FILE=$DIR/celebrate.json
LOCK=$DIR/celebrate.lock
CHAT_URL=${CELEBRATE_CHAT_URL:-http://mattermost:8065}
CHAT_TOKEN=${CELEBRATE_CHAT_TOKEN:-}
CHAT_CHANNEL=${CELEBRATE_CHAT_CHANNEL_ID:-}
MAX_BODY=2048

reply() { printf 'Content-Type: application/json\r\nCache-Control: no-store\r\n\r\n%s\n' "$1"; exit 0; }
fail() { reply "$(jq -cn --arg e "$1" --arg m "$2" '{ok: false, error: $e, message: $m}')"; }

[ -n "${LAUNCHER_API_KEY:-}" ] && [ "${HTTP_X_LAUNCHER_KEY:-}" = "$LAUNCHER_API_KEY" ] || fail forbidden "Not allowed."

uid=${PATH_INFO#/}
case "$uid" in ''|*[!A-Za-z0-9]*) fail bad_user "Sign in again to celebrate." ;; esac
[ "${#uid}" -le 128 ] || fail bad_user "Sign in again to celebrate."
name=${HTTP_X_AUTHENTIK_NAME:-${HTTP_X_AUTHENTIK_USERNAME:-}}

now=${CELEBRATE_NOW:-$(date +%s)}
case "$now" in ''|*[!0-9]*) now=$(date +%s) ;; esac

# Query: after (a join number) and since (seconds since 1970).
after=0; since=-1
old_ifs=$IFS; IFS='&'
for kv in ${QUERY_STRING:-}; do
  case "$kv" in
    after=*) v=${kv#after=}; case "$v" in ''|*[!0-9]*) ;; *) after=$v ;; esac ;;
    since=*) v=${kv#since=}; case "$v" in ''|*[!0-9]*) ;; *) since=$v ;; esac ;;
  esac
done
IFS=$old_ifs

method=${REQUEST_METHOD:-GET}
req='{}'
if [ "$method" = POST ]; then
  case "${CONTENT_TYPE:-}" in application/json*) ;; *) fail bad_request "Send JSON." ;; esac
  len=${CONTENT_LENGTH:-0}
  case "$len" in ''|*[!0-9]*) fail bad_request "Send JSON." ;; esac
  [ "$len" -gt 0 ] && [ "$len" -le "$MAX_BODY" ] || fail bad_request "That's too long."
  req=$(head -c "$len")
  printf '%s' "$req" | jq -e 'type == "object"' >/dev/null 2>&1 || fail bad_request "Send JSON."
elif [ "$method" != GET ]; then
  fail bad_method "Not supported."
fi

chat_on=false
[ -n "$CHAT_TOKEN" ] && [ -n "$CHAT_CHANNEL" ] && chat_on=true

mkdir -p "$DIR"
lock() {
  i=0
  until mkdir "$LOCK" 2>/dev/null; do
    i=$((i + 1)); [ "$i" -lt 50 ] || return 1; sleep 0.1
  done
}
unlock() { rmdir "$LOCK" 2>/dev/null || true; }
trap unlock EXIT

# The whole update: the stored state, this request and the time in; the new
# state, the answer and the chat posts to make or edit out.
PROG='
def kinds: ["sale", "five", "cheers", "fire"];
def verb: {sale: "landed a sale", five: "sent the team a high five", cheers: "raised a glass", fire: "is celebrating"};
def mark: {sale: "🏆", five: "🙌", cheers: "🍻", fire: "🎆"};
def trim: gsub("^\\s+|\\s+$"; "");
def who: ($name | tostring | gsub("[\\r\\n\\t]"; " ") | trim | .[0:60]) | if . == "" then "Someone" else . end;
def others($m): [$m.people[] | select(.u != $m.u) | .name];
def message($m):
  mark[$m.kind] + " **" + $m.by + "** " + verb[$m.kind]
  + (if $m.note != "" then " · " + $m.note else "" end)
  + (others($m) as $o | ($o | length) as $n
     | if $n == 0 then ""
       else "\n" + (if $n <= 2 then ($o | join(" and "))
                    else ($o[0:2] | join(", ")) + " and " + ($n - 2 | tostring) + (if $n == 3 then " other" else " others" end) end)
            + " joined in (" + ($m.presses | tostring) + " presses)" end);
def pub($m): {id: $m.id, kind: $m.kind, by: $m.by, note: $m.note, start: $m.start, presses: $m.presses,
              people: [$m.people[] | {name, n}], mine: ($m.u == $uid)};
def pubjoin: {seq, name, kind, mine: (.u == $uid)};
def islive: ($now - .start) < 60;
def err($e; $msg): {error: $e, message: $msg};

(if type == "object" and (.items | type) == "array" then . else {seq: 0, items: []} end)
| .seq = ((.seq // 0) | if type == "number" then . else 0 end)
| .items |= map(select(type == "object" and ($now - (.start // 0)) < 86400))
| . as $before
| ($req.action // "") as $action
| (.items | length) as $len
| (if $len > 0 and (.items[$len - 1] | islive) then $len - 1 else null end) as $li
| (if $method != "POST" then {st: ., out: {}}
   elif $action == "press" then
     ($req.kind // "") as $kind
     | if (kinds | index($kind)) == null then {e: err("bad_kind"; "Pick one of the celebrations.")}
       elif $li == null then
         {st: (.items += [{id: "\($now)-\(.seq + 1)", kind: $kind, by: who, u: $uid, note: "",
                           start: $now, day: ($now | strflocaltime("%Y-%m-%d")), presses: 1,
                           people: [{u: $uid, name: who, n: 1, s: $now, c: 1}], joins: [],
                           post: "", dirty: false, patched: 0}]
                | .seq += 1),
          out: {started: true, seq: 0}}
       else
         .items[$li] as $m
         | ($m.people | map(.u == $uid) | index(true)) as $pi
         | (if $pi == null then null else $m.people[$pi] end) as $p
         | if $p != null and $p.n >= 120 then {e: err("limit"; "That is plenty for this one.")}
           elif $p != null and $p.s == $now and $p.c >= 4 then {e: err("too_fast"; "Slow down a little.")}
           else
             (.seq + 1) as $seq
             | {st: (.seq = $seq
                     | .items[$li].presses += 1
                     | .items[$li].dirty = true
                     | .items[$li].joins = ((.items[$li].joins + [{seq: $seq, u: $uid, name: who, kind: $kind}]) | .[-300:])
                     | if $pi == null then .items[$li].people += [{u: $uid, name: who, n: 1, s: $now, c: 1}]
                       else .items[$li].people[$pi] |= (.n += 1 | .c = (if .s == $now then .c + 1 else 1 end) | .s = $now) end),
                out: {started: false, seq: $seq}}
           end
       end
   elif $action == "note" then
     ($req.id // "" | tostring) as $id
     | ((.items | map(.id == $id) | index(true))) as $mi
     | (($req.note // "") | tostring | gsub("[\\r\\n\\t]"; " ") | trim) as $note
     | if $mi == null then {e: err("not_found"; "That celebration has ended.")}
       elif .items[$mi].u != $uid then {e: err("forbidden"; "Only the person who started it can add a note.")}
       elif ($now - .items[$mi].start) > 15 then {e: err("too_late"; "The note can only be added in the first few seconds.")}
       elif ($note | length) > 80 then {e: err("bad_note"; "Keep the note to 80 characters.")}
       else {st: (.items[$mi].note = $note | .items[$mi].dirty = true), out: {}}
       end
   else {e: err("bad_request"; "Unknown action.")}
   end) as $r
| if $r.e then {state: $before, changed: false, reply: ({ok: false} + $r.e), chat: []}
  else
    $r.st
    | (if $chat then
         reduce range(0; .items | length) as $i ({st: ., chat: []};
           .st.items[$i] as $m
           | if $m.post == "" and $r.out.started == true and $i == (.st.items | length) - 1 then
               .st.items[$i].post = "pending" | .st.items[$i].patched = $now
               | .chat += [{op: "create", id: $m.id, msg: message($m)}]
             elif ($m.dirty == true) and ($m.post | test("^[a-z0-9]{8,64}$"))
                  and ((($now - $m.start) >= 60) or (($now - $m.patched) >= 5)) then
               .st.items[$i].dirty = false | .st.items[$i].patched = $now
               | .chat += [{op: "patch", id: $m.id, post: $m.post, msg: message(.st.items[$i])}]
             else . end)
       else {st: ., chat: []} end) as $c
    | $c.st
    | (.items | length) as $n
    | (if $n > 0 and (.items[$n - 1] | islive) then .items[$n - 1] else null end) as $live
    | {state: .,
       changed: (. != $before),
       chat: $c.chat,
       reply: ({ok: true, now: $now,
                today: ([.items[] | select(.day == ($now | strflocaltime("%Y-%m-%d")))] | length),
                live: (if $live then pub($live) else null end),
                joins: (if $live then [$live.joins[] | select(.seq > $after) | pubjoin] | .[-60:] else [] end),
                missed: (if $since >= 0 then
                           [.items[] | select((islive | not) and .start > $since) | pub(.) + {joins: [.joins[-12:][] | {name, kind}]}] | .[-10:]
                         else [] end)}
               + $r.out)}
  end
'

lock || fail busy "Try again in a moment."
state='{}'
[ -s "$FILE" ] && state=$(cat "$FILE")
out=$(printf '%s' "$state" | jq -c \
  --argjson now "$now" --arg uid "$uid" --arg name "$name" --arg method "$method" \
  --argjson req "$req" --argjson after "$after" --argjson since "$since" --argjson chat "$chat_on" \
  "$PROG" 2>/dev/null) || out=$(printf '{}' | jq -c \
  --argjson now "$now" --arg uid "$uid" --arg name "$name" --arg method "$method" \
  --argjson req "$req" --argjson after "$after" --argjson since "$since" --argjson chat "$chat_on" \
  "$PROG")
if [ "$(printf '%s' "$out" | jq -r .changed)" = true ]; then
  printf '%s' "$out" | jq -c .state > "$FILE.new" && mv "$FILE.new" "$FILE"
fi
unlock

# Chat posts, outside the lock. A failed call never fails the request.
chat_call() {
  curl -sS -m 4 -X "$1" -H "Authorization: Bearer $CHAT_TOKEN" -H 'Content-Type: application/json' \
    --data-binary "$3" "$CHAT_URL/api/v4/$2" 2>/dev/null || true
}
printf '%s' "$out" | jq -c '.chat[]' | while IFS= read -r op; do
  kind=$(printf '%s' "$op" | jq -r .op)
  id=$(printf '%s' "$op" | jq -r .id)
  msg=$(printf '%s' "$op" | jq -r .msg)
  if [ "$kind" = create ]; then
    res=$(chat_call POST posts "$(jq -cn --arg c "$CHAT_CHANNEL" --arg m "$msg" '{channel_id: $c, message: $m}')")
    post=$(printf '%s' "$res" | jq -r '.id // "" | select(test("^[a-z0-9]{8,64}$"))' 2>/dev/null || true)
    lock || continue
    jq -c --arg id "$id" --arg post "$post" \
      '.items |= map(if .id == $id and .post == "pending" then .post = $post else . end)' "$FILE" > "$FILE.new" \
      && mv "$FILE.new" "$FILE"
    unlock
  else
    post=$(printf '%s' "$op" | jq -r .post)
    chat_call PUT "posts/$post/patch" "$(jq -cn --arg m "$msg" '{message: $m}')" >/dev/null
  fi
done

reply "$(printf '%s' "$out" | jq -c .reply)"
