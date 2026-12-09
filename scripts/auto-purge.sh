#!/usr/bin/env bash
# Runs purgePosts when the things that decide what belongs in a feed change.
#
# The service only ever ADDS rows. Tightening a filter stops new junk but leaves
# what is already indexed; adding an account to the moderation list blocks its
# future posts but not its past ones. This closes both gaps without anyone
# having to remember.
#
# Two independent triggers, each running only the mode it implies — the
# --rejected sweep re-hydrates every stored post from the AppView, so it must
# not fire merely because someone was added to the blocklist:
#
#   data/filters.json changed        -> purgePosts --rejected
#   the moderation list changed      -> purgePosts --blocked
#
# SAFETY: a valid-but-wrong regex passes hot-reload validation and would delete
# the feed. So every run is a dry run first, and the deletion is applied only if
# the count is below both an absolute and a proportional limit — and above a
# floor, without which a small feed cannot be swept at all. Over the limit,
# nothing is touched and a notification goes out for a human to look.
#
# Runs on the HOST (it drives docker), one copy per box, each watching its own
# state. No cross-box ordering: the standby fires when the synced filters reach
# it. Cheap hash checks every run; a container starts only on a real change.
#
# A sweep that FAILED stays in the state file and is tried again on the next
# run. Only two things take it off the list: it was done, or it was withheld.
set -uo pipefail

PROJECT="${AUTO_PURGE_PROJECT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../bsky-feedgen" 2>/dev/null && pwd)}"
STATE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STATE="$STATE_DIR/auto-purge.state"
WITHHELD="$STATE_DIR/auto-purge.withheld"
NOTIFIED="$STATE_DIR/auto-purge.notified"
LOG="$STATE_DIR/auto-purge.log"

NTFY_TOPIC="${NTFY_TOPIC:-}"          # unset = log only, never notify
NTFY_URL="${NTFY_URL:-https://ntfy.sh}" # any ntfy server
MAX_ABS="${AUTO_PURGE_MAX_ABS:-25}"     # never auto-delete more rows than this
MAX_PCT="${AUTO_PURGE_MAX_PCT:-5}"      # ...nor more than this share of stored rows
MIN_ABS="${AUTO_PURGE_MIN_ABS:-5}"      # ...but a sweep this small is never suspicious
NOTIFY_EVERY=21600                      # 6h, same throttle as the parity check

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$LOG"; }

# The ntfy topic is public to anyone who knows the name: short reasons only,
# never a hostname, IP or path.
#
# notify <reason key> <text>. The throttle is per reason: one shared clock meant
# that a sweep withheld in one feed silenced a different failure for six hours.
notify() {
  local key="$1" now last
  shift
  [ -n "$NTFY_TOPIC" ] || { log "no NTFY_TOPIC set, not notifying: $*"; return; }
  now=$(date +%s)
  last=$(awk -v k="$key" '$1 == k { t = $2 } END { print t + 0 }' "$NOTIFIED" 2>/dev/null)
  if [ $((now - ${last:-0})) -lt "$NOTIFY_EVERY" ]; then
    log "notify suppressed (throttled): $*"
    return
  fi
  if curl -fsS -m 20 -H "Title: bsky-feedgen auto-purge" -d "$*" "$NTFY_URL/$NTFY_TOPIC" >/dev/null 2>&1; then
    { awk -v k="$key" '$1 != k' "$NOTIFIED" 2>/dev/null; echo "$key $now"; } > "$NOTIFIED.tmp" \
      && mv "$NOTIFIED.tmp" "$NOTIFIED"
  else
    log "notify FAILED to send: $*"
  fi
}

# Cron starts this every five minutes whether or not the last one has finished,
# and a sweep re-hydrates a whole feed. Two at once would race on the state file
# and delete the same rows twice.
exec 9> "$STATE_DIR/auto-purge.lock"
flock -n 9 || exit 0

# Keep a file to its last $2 lines, once it is well past them.
trim() {
  [ -f "$1" ] || return 0
  [ "$(wc -l < "$1")" -gt $(($2 + $2 / 2)) ] || return 0
  # Written back in place rather than moved over: this runs as whoever owns the
  # cron job, and the file keeps its owner that way.
  local kept
  kept=$(tail -n "$2" "$1") && printf '%s\n' "$kept" > "$1"
}
trim "$LOG" 2000
trim "$WITHHELD" 300

[ -d "$PROJECT" ] || { log "ERROR project dir not found: $PROJECT"; exit 1; }
cd "$PROJECT" || exit 1
trim data/auto-purge-withheld.jsonl 300

# ---- keep purgePosts' database snapshots from growing without limit --------
#
# Every applied sweep copies the WHOLE database beside its dump, and nothing
# ever removed those copies. By 2026-08-09 there were 38 — 24 MB against a
# 648 KB database — and backupAll.sh was packing all of them into every nightly
# bundle, so dailies had grown 5 -> 12 MB and the standby's 300 MB cap held
# about three weeks instead of the two months its own comment claims.
#
# A snapshot is the undo for ONE sweep. It stops meaning anything once
# retention has aged those rows out of the live database anyway, which at 72 h
# is long before the twentieth-newest of them.
#
# Runs before the change detection below, not after the sweep, so a snapshot
# left by a purgePosts run made BY HAND is cleaned up on the next tick too.
KEEP_SNAPSHOTS="${AUTO_PURGE_KEEP_SNAPSHOTS:-20}"
prune_snapshots() {
  [ -d data ] || return 0
  # Newest first; everything past the keep count goes. The case re-checks each
  # name before deleting: this runs as root every five minutes, and the cost of
  # being wrong about one glob is the database sitting in the same directory.
  ls -1t data/db-backup-purge-*.sqlite 2>/dev/null \
    | tail -n +"$((KEEP_SNAPSHOTS + 1))" \
    | while IFS= read -r snap; do
        case "$snap" in
          data/db-backup-purge-*.sqlite)
            rm -f -- "$snap" && log "pruned old snapshot ${snap#data/}"
            ;;
        esac
      done
}
prune_snapshots || true

# ---- cheap change detection, no container ----------------------------------

filters_hash() { sha256sum data/filters.json 2>/dev/null | cut -d' ' -f1; }

# "<feed> <list uri>" for every feed that has one.
feed_lists() {
  python3 -c "
import json
for k, f in json.load(open('data/filters.json'))['feeds'].items():
    if f.get('excludeListUri'): print(k, f['excludeListUri'])
" 2>/dev/null
}

# Hash the DIDs the AppView actually hydrates — that set is what blocks posts.
# listItemCount is not usable: it counts records whose accounts may be gone.
list_hash() {
  local uri="$1" all="" cursor="" last="" page dids
  # 100 accounts a page, so this is a list of 50,000.
  for _ in $(seq 500); do
    page=$(curl -fsS -m 30 --get \
      --data-urlencode "list=$uri" --data-urlencode "limit=100" \
      ${cursor:+--data-urlencode "cursor=$cursor"} \
      "https://public.api.bsky.app/xrpc/app.bsky.graph.getList") || return 1
    dids=$(printf '%s' "$page" | python3 -c "
import sys,json
d=json.load(sys.stdin)
print('\n'.join((i.get('subject') or {}).get('did') or '' for i in d['items']))
print('CURSOR:'+(d.get('cursor') or ''))
") || return 1
    all+=$(printf '%s' "$dids" | grep -v '^CURSOR:')$'\n'
    last="$cursor"
    cursor=$(printf '%s' "$dids" | sed -n 's/^CURSOR://p')
    if [ -z "$cursor" ]; then
      printf '%s' "$all" | tr -d ' ' | grep -v '^$' | sort -u | sha256sum | cut -d' ' -f1
      return 0
    fi
    [ "$cursor" != "$last" ] || return 1
  done
  return 1
}

PREV_FH=""; PREV_LH=""; FOLLOWUP=""; PENDING=""
[ -f "$STATE" ] && {
  PREV_FH=$(sed -n '1p' "$STATE"); PREV_LH=$(sed -n '2p' "$STATE")
  FOLLOWUP=$(sed -n '3p' "$STATE"); PENDING=$(sed -n '4p' "$STATE")
}

FH="$(filters_hash)"
[ -n "$FH" ] || { log "ERROR cannot hash data/filters.json"; exit 1; }
LISTS="$(feed_lists)" || { log "ERROR cannot read data/filters.json"; exit 1; }

# One hash per FEED, "feed=hash feed=hash". A single hash over every list
# together cannot see an account that moves between them: blocked on one feed
# yesterday, blocked on another today, and the union has not changed.
#
# A list that cannot be read keeps the hash it had — unreachable is not changed,
# and it must not hold up a filter change either.
prev_hash() { printf '%s\n' $PREV_LH | sed -n "s/^$1=//p"; }
LH=""; LIST_FEEDS=""; CHANGED_LISTS=""
declare -A SEEN=()
while read -r feed uri; do
  [ -n "$feed" ] || continue
  LIST_FEEDS+=" $feed"
  if [ -z "${SEEN[$uri]:-}" ]; then
    SEEN[$uri]=$(list_hash "$uri") || SEEN[$uri]="?"
  fi
  hash="${SEEN[$uri]}"
  prev="$(prev_hash "$feed")"
  if [ "$hash" = "?" ]; then
    log "WARN the moderation list of $feed is unreachable"
    hash="$prev"
    [ -n "$hash" ] || { [ -n "$PREV_FH" ] && continue; hash="?"; }
  elif [ "$hash" != "$prev" ] && [ "$prev" != "?" ]; then
    CHANGED_LISTS+=" $feed"
  fi
  LH+=" $feed=$hash"
done <<< "$LISTS"
LH="${LH# }"

# Written whole and moved into place, so a run that dies half way leaves the
# previous state rather than part of the new one.
save_state() {
  printf '%s\n%s\n%s\n%s\n' "$FH" "$LH" "$FOLLOWUP" "$PENDING" > "$STATE.tmp" && mv "$STATE.tmp" "$STATE"
}

# First ever run: record the baseline and do nothing. Otherwise a fresh install
# would sweep the whole feed on its first tick.
if [ -z "$PREV_FH" ]; then
  save_state
  log "baseline recorded, no action on first run"
  exit 0
fi

SERVICES="$(docker compose config --services 2>/dev/null)"
SERVICE="${FEEDGEN_SERVICE:-${SERVICES%%$'\n'*}}"

# What is still owed: "mode:feed mode:feed". Added to here, and taken off only
# by a sweep that was done or withheld.
owe() {
  local m="$1" feed
  shift
  for feed in "$@"; do
    case " $PENDING " in *" $m:$feed "*) ;; *) PENDING="${PENDING:+$PENDING }$m:$feed" ;; esac
  done
}
paid() {
  local out="" item
  for item in $PENDING; do [ "$item" = "$1:$2" ] || out="${out:+$out }$item"; done
  PENDING="$out"
  save_state
}

# ---- the follow-up --blocked sweep -----------------------------------------
#
# A block reaches this script and the service at DIFFERENT times. This script
# sees it on the next 5-minute tick; the service re-reads the list only once an
# hour. Until it does, the blocked account's new posts are still accepted, and
# the one sweep the list change triggered is over by then. Nothing else
# triggers another, so those posts stayed for the whole retention period.
# Measured 2026-10-08: the block was seen at 02:10, swept at 02:30, the service
# re-read the list at 03:05, and two posts indexed at 02:33 and 03:03 stayed.
#
# So a list change also schedules a second --blocked sweep for after the
# service has re-read every list. Not a fixed delay: a refresh can fail and
# keep the old membership (it did for four hours on 2026-10-07), so the sweep
# waits for the service's own log line saying each list was read. Line 3 of the
# state file holds the time of the change; empty means nothing is pending.
FOLLOWUP_GIVE_UP=$((6 * 3600))

# True once the service has logged a successful read of every list since $1.
service_reread_lists_since() {
  local since="$1" logs uri
  logs=$(docker compose logs --no-log-prefix --since "$since" "$SERVICE" 2>/dev/null) || return 1
  while read -r _ uri; do
    [ -n "$uri" ] || continue
    printf '%s\n' "$logs" | grep -F "exclude list $uri: " | grep -Eq ': [0-9]+ accounts$' || return 1
  done <<< "$LISTS"
  return 0
}

NOW=$(date +%s)
if [ -n "$CHANGED_LISTS" ]; then
  FOLLOWUP="$NOW"
elif [ -n "$FOLLOWUP" ]; then
  if service_reread_lists_since "$FOLLOWUP"; then
    log "service has re-read the moderation list: follow-up blocked sweep"
    owe blocked $LIST_FEEDS
    FOLLOWUP=""
  elif [ $((NOW - FOLLOWUP)) -gt "$FOLLOWUP_GIVE_UP" ]; then
    log "WARN service has not re-read the moderation list in 6 h, follow-up sweep dropped"
    notify followup "auto-purge: the service has not re-read the moderation list in 6 h"
    FOLLOWUP=""
  fi
fi

# ---- act -------------------------------------------------------------------

purge() { # mode, extra args...
  local m="$1"; shift
  docker compose run --rm -T "$SERVICE" yarn purgePosts "--$m" --json "$@" 2>/dev/null < /dev/null \
    | grep -E '^\{' | tail -1
}

# EVERY SWEEP IS SCOPED TO ONE FEED, and the cap is judged against that feed's
# own stored rows. This is not a refinement; the box-wide version was broken.
#
# A box-wide sweep reports one count against one total, so the cap saw 103 of
# 1635 and refused. Those 103 were 99 rows in one feed — left over from a toggle
# its owner had deliberately changed — plus 4 in a DIFFERENT feed from the edit
# that had just been made on purpose. The 4 could not be applied until the 99
# aged out of retention, which is days, and until then no edit to any feed would
# apply anything: the page would say saved and the sweep would silently do
# nothing. A cap that turns one feed's backlog into a freeze on every other feed
# protects nobody.
#
# Per feed the same numbers decide correctly: 4 of 251 is under that feed's own
# cap and goes; 99 of 871 is over its own and is still held for a human. The
# cap's purpose is unchanged — only what it is measured against.
feed_keys() {
  python3 -c "
import json
d = json.load(open('data/filters.json'))
print(' '.join(k for k in d.get('feeds', {})))
" 2>/dev/null
}

FEEDS="$(feed_keys)"
if [ -z "$FEEDS" ]; then
  log "ERROR cannot read the feed list from data/filters.json"
  notify feeds "auto-purge failed: cannot read the feed list"
  exit 1
fi
# A feed taken out of the config cannot be swept, and would stay owed forever.
STILL=""
for item in $PENDING; do
  case " $FEEDS " in *" ${item#*:} "*) STILL="${STILL:+$STILL }$item" ;; esac
done
PENDING="$STILL"
[ "$FH" = "$PREV_FH" ] || owe rejected $FEEDS
owe blocked $CHANGED_LISTS

NEW_STATE="$(printf '%s\n%s\n%s\n%s' "$FH" "$LH" "$FOLLOWUP" "$PENDING")"
[ "$NEW_STATE" = "$(cat "$STATE")" ] || save_state
[ -n "$PENDING" ] || exit 0
[ -z "$CHANGED_LISTS" ] && [ "$FH" = "$PREV_FH" ] || log "change detected, to sweep: $PENDING"

# Into the log, and into data/, which IS mounted into the container — that file
# is the only way a refused sweep can reach the admin page. An applied sweep at
# least leaves a dump beside the database; a withheld one deletes nothing and so
# leaves nothing, which made the most interesting thing this script does the one
# thing nobody could see afterwards. `feed` is in the record because the sweep
# is scoped to one: without it the page showed the row under whichever feed
# happened to be selected.
withhold() { # mode feed count stored limit
  local at
  at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  log "--$1 $2: WITHHELD, would delete $3 of $4 (limit $5)"
  printf '%s %s feed=%s count=%s stored=%s limit=%s\n' "$at" "$@" >> "$WITHHELD"
  printf '{"at":"%s","mode":"%s","feed":"%s","count":%s,"stored":%s,"limit":%s}\n' "$at" "$@" \
    >> data/auto-purge-withheld.jsonl \
    || log "WARN could not append to data/auto-purge-withheld.jsonl"
  notify "withheld-$1-$2" "withheld $1 purge: $3 of $4 rows in one feed, over limit $5 - check manually"
}

field() { python3 -c "import sys,json;print(json.load(sys.stdin).get('$1',''))" 2>/dev/null; }

for item in $PENDING; do
  m="${item%%:*}"
  feed="${item#*:}"
  DRY="$(purge "$m" --feed "$feed")"
  if [ -z "$DRY" ]; then
    log "ERROR --$m $feed: dry run produced no JSON, will try again"
    notify failed "auto-purge failed: no output from $m"
    continue
  fi

  COUNT=$(printf '%s' "$DRY" | field count)
  STORED=$(printf '%s' "$DRY" | field stored)
  if [ -z "$COUNT" ] || [ -z "$STORED" ]; then
    log "ERROR --$m $feed: unparsable JSON, will try again"
    notify failed "auto-purge failed: bad output from $m"
    continue
  fi

  # Silent when there is nothing to do. This runs once per feed, and a line per
  # feed per trigger would bury the runs that did something.
  if [ "$COUNT" -eq 0 ]; then
    paid "$m" "$feed"
    continue
  fi

  # The proportional rule asks "is this share of the feed suspicious?", and
  # below about twenty rows that question has no meaning: at 7 stored posts
  # 5% floors to zero, the old `max(1, …)` made the cap ONE row, and an
  # ordinary two-row correction on a seven-post feed was refused six times
  # over two days with nothing whatever wrong with it. MIN_ABS says the other
  # half out loud — a sweep this small is never suspicious, whatever share of
  # a nearly empty feed it happens to be. A runaway pattern taking the whole
  # feed is still over the floor and still withheld.
  LIMIT_PCT=$(( STORED * MAX_PCT / 100 ))
  LIMIT=$(( LIMIT_PCT < MAX_ABS ? LIMIT_PCT : MAX_ABS ))
  [ "$LIMIT" -lt "$MIN_ABS" ] && LIMIT="$MIN_ABS"

  if [ "$COUNT" -gt "$LIMIT" ]; then
    withhold "$m" "$feed" "$COUNT" "$STORED" "$LIMIT"
    paid "$m" "$feed"
    continue
  fi

  # The apply works the list out again, against filters that may have been saved
  # since the dry run, so the cap goes with it and is judged on ITS count.
  OUT="$(purge "$m" --apply --max "$LIMIT" --feed "$feed")"
  APPLIED=$(printf '%s' "$OUT" | field count)
  if [ -z "$APPLIED" ]; then
    log "ERROR --$m $feed: apply produced no usable JSON, will try again"
    notify failed "auto-purge failed while applying $m"
    continue
  fi
  if [ "$(printf '%s' "$OUT" | field refused)" = "True" ]; then
    withhold "$m" "$feed" "$APPLIED" "$STORED" "$LIMIT"
  else
    log "--$m $feed: deleted $APPLIED of $STORED"
  fi
  paid "$m" "$feed"
done
