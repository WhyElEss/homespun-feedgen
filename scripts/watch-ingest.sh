#!/usr/bin/env bash
# Says so when this box stops taking in new posts.
#
# The service can be up, healthy and answering while nothing new arrives: on
# 2026-12-07 a Jetstream host stopped replaying from one cursor, the
# subscription reconnected every 70 seconds for four hours, and both boxes
# served a frozen feed. Every other check stayed green: the public address
# answered (watch-feed.sh), the two boxes agreed with each other (they had
# stopped at the same point), and a probe without a cursor found the host
# healthy. The one thing that tells is how old the newest stored cursor is.
#
# So this reads that age, on this box, against the wall clock. Run it from cron
# on every box that ingests:
#
#   */5 * * * * NTFY_TOPIC=your-topic /bin/bash /path/to/cron-tasks/watch-ingest.sh
#
# The project is found next to cron-tasks/ (…/cron-tasks/watch-ingest.sh ->
# …/bsky-feedgen), or named in WATCH_INGEST_PROJECT. Two readings in a row past the
# limit before it speaks, so a restart that is still catching up is not an
# alarm; then at most every six hours while it lasts, and once when it moves.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT="${WATCH_INGEST_PROJECT:-$(cd "$HERE/../bsky-feedgen" 2>/dev/null && pwd)}"
STATE="$HERE/watch-ingest.state"
MAX_AGE="${WATCH_INGEST_MAX_AGE:-600}"  # seconds; live ingest runs 1-2 s behind
MISSES="${WATCH_INGEST_MISSES:-2}"
NAME="${WATCH_INGEST_NAME:-$(hostname -s 2>/dev/null || echo this box)}"
NTFY_TOPIC="${NTFY_TOPIC:-}"            # unset = exit code only
NTFY_URL="${NTFY_URL:-https://ntfy.sh}" # any ntfy server
REPEAT=21600

# bad readings in a row, when they began, when it was last reported (0 = not yet)
FAILS=0; SINCE=0; TOLD=0
[ -f "$STATE" ] && read -r FAILS SINCE TOLD < "$STATE"
NOW=$(date +%s)

save() { echo "$FAILS $SINCE $TOLD" > "$STATE.tmp" && mv "$STATE.tmp" "$STATE"; }

# Short reasons only: an ntfy topic is readable by anyone who knows its name.
notify() {
  [ -n "$NTFY_TOPIC" ] || return 0
  curl -fsS -m 20 -H "Title: bsky-feedgen ingest" -H "Priority: high" -d "$*" "$NTFY_URL/$NTFY_TOPIC" >/dev/null 2>&1
}

# The newest cursor of ANY endpoint: a cursor is the time of an event on every
# Jetstream host, the row of an endpoint no longer used only gets older, and
# after a switch the service carries on from the newest one. Read inside the
# container, which has the database mounted and the driver installed; the
# hosts have no sqlite3.
CURSOR=""
if [ -d "$PROJECT" ]; then
  CURSOR=$(cd "$PROJECT" && docker compose exec -T bsky-feedgen node -e '
    const db = require("better-sqlite3")(process.env.FEEDGEN_SQLITE_LOCATION, { readonly: true })
    console.log(db.prepare("select max(cursor) c from sub_state").get().c ?? "")
  ' newest-cursor 2>/dev/null < /dev/null | tail -n 1)
fi

case "$CURSOR" in
  ''|*[!0-9]*) AGE=-1 ;;
  *) AGE=$(( NOW - CURSOR / 1000000 )) ;;
esac

if [ "$AGE" -ge 0 ] && [ "$AGE" -le "$MAX_AGE" ]; then
  if [ "$TOLD" -gt 0 ]; then
    notify "ingest on $NAME is moving again, after about $(((NOW - SINCE) / 60)) min" || exit 1
  fi
  FAILS=0; SINCE=0; TOLD=0
  save
  exit 0
fi

FAILS=$((FAILS + 1))
[ "$SINCE" -gt 0 ] || SINCE="$NOW"
if [ "$FAILS" -ge "$MISSES" ] && [ $((NOW - TOLD)) -ge "$REPEAT" ]; then
  if [ "$AGE" -lt 0 ]; then
    MSG="ingest on $NAME: could not read the cursor - is the service running?"
  else
    MSG="ingest on $NAME has STOPPED: the newest post it took in is $((AGE / 60)) min old"
  fi
  # Not marked as told unless it went out, so the next run tries again.
  notify "$MSG" && TOLD="$NOW"
fi
save
exit 1
