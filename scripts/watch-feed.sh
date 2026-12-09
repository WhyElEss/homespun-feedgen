#!/usr/bin/env bash
# Asks a feed's public address whether it answers, and says so when it does not.
#
# Runs on a DIFFERENT machine from the one it watches — a box that is down
# cannot report it. From cron:
#
#   */5 * * * * NTFY_TOPIC=your-topic \
#               WATCH_URL=https://feed.example.com/xrpc/app.bsky.feed.describeFeedGenerator \
#               /bin/bash /path/to/cron-tasks/watch-feed.sh
#
# Two misses in a row before it speaks, so one lost request is not an alarm;
# then at most every six hours while it lasts, and once when it is back.
set -uo pipefail

STATE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/watch-feed.state"
WATCH_URL="${WATCH_URL:?set WATCH_URL}"
NTFY_TOPIC="${NTFY_TOPIC:-}"            # unset = exit code only
NTFY_URL="${NTFY_URL:-https://ntfy.sh}" # any ntfy server
MISSES="${WATCH_MISSES:-2}"
REPEAT=21600

# misses in a row, when they began, when it was last reported (0 = not yet)
FAILS=0; SINCE=0; TOLD=0
[ -f "$STATE" ] && read -r FAILS SINCE TOLD < "$STATE"
NOW=$(date +%s)

save() { echo "$FAILS $SINCE $TOLD" > "$STATE.tmp" && mv "$STATE.tmp" "$STATE"; }

# Short reasons only, never the address: an ntfy topic is readable by anyone who
# knows its name.
notify() {
  [ -n "$NTFY_TOPIC" ] || return 0
  curl -fsS -m 20 -H "Title: bsky-feedgen watch" -H "Priority: high" -d "$*" "$NTFY_URL/$NTFY_TOPIC" >/dev/null 2>&1
}

# The body is checked too: a parked page, or a tunnel's own error page, can
# answer 200 as well.
BODY=$(curl -fsS -m 20 "$WATCH_URL" 2>/dev/null) || BODY=""
case "$BODY" in
  *'"feeds"'*)
    if [ "$TOLD" -gt 0 ]; then
      notify "the feed is back, after about $(((NOW - SINCE) / 60)) min" || exit 1
    fi
    FAILS=0; SINCE=0; TOLD=0
    save
    exit 0
    ;;
esac

FAILS=$((FAILS + 1))
[ "$SINCE" -gt 0 ] || SINCE="$NOW"
if [ "$FAILS" -ge "$MISSES" ] && [ $((NOW - TOLD)) -ge "$REPEAT" ]; then
  # Not marked as told unless it went out, so the next run tries again.
  notify "the feed is DOWN: no answer from its public address" && TOLD="$NOW"
fi
save
exit 1
