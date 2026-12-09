#!/usr/bin/env bash
# Keeps a standby box in step with this one. Runs on the HOST, from cron:
#
#   */10 * * * * STANDBY=root@standby.example STANDBY_KEY=/path/to/key \
#                /bin/bash /path/to/cron-tasks/sync-standby.sh
#
# Two things cross, over a key that can do nothing else there
# (accept-standby.sh):
#
#   data/filters.json      as it is
#   posts deleted by hand  from the dumps the delete button, purgePosts --uri
#                          and --author leave. A sweep is not sent: the standby
#                          runs its own, from the same filters and lists.
#
# The list of deletes is the last week of them, every time. The standby skips
# what it does not hold, so one that was down or behind is caught up without
# either box having to remember what the other has seen.
#
# Source changes do not cross. They are shipped by hand and need a rebuild.
set -uo pipefail

STATE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT="${FEEDGEN_PROJECT:-$(cd "$STATE_DIR/../bsky-feedgen" 2>/dev/null && pwd)}"
LOG="$STATE_DIR/sync-standby.log"
STANDBY="${STANDBY:?set STANDBY=user@host}"
STANDBY_KEY="${STANDBY_KEY:?set STANDBY_KEY=/path/to/key}"
DAYS="${SYNC_DELETES_DAYS:-8}"

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$LOG"; }

if [ -f "$LOG" ] && [ "$(wc -l < "$LOG")" -gt 1500 ]; then
  kept=$(tail -n 1000 "$LOG") && printf '%s\n' "$kept" > "$LOG"
fi

cd "$PROJECT" || { log "ERROR no project at '$PROJECT'"; exit 1; }

FAILED=0
# send <what> — stdin goes across. -T because there is no terminal to have, and
# ssh's remark about that used to land in the log on every run.
send() {
  local out rc
  out=$(ssh -T -i "$STANDBY_KEY" -o BatchMode=yes -o ConnectTimeout=15 "$STANDBY" "$1" 2>&1)
  rc=$?
  [ "$rc" -eq 0 ] || FAILED=1
  # Quiet when nothing changed; every real update and every failure is logged.
  [ "$rc" -eq 0 ] && [ "$out" = "unchanged" ] || log "$1: rc=$rc $out"
}

hand_deletes() {
  python3 - "$DAYS" <<'PY'
import datetime, glob, json, re, sys

# The reasons the Activity tab reads as "by hand" — src/adminActivity.ts.
BY_HAND = {'deleted by hand', 'author', 'named uri', 'not retrievable'}
oldest = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=int(sys.argv[1]))

seen, out = set(), []
for name in sorted(glob.glob('data/purged-*.json'), reverse=True):
    m = re.fullmatch(r'data/purged-(\d{8}T\d{6})Z\.json', name)
    if not m:
        continue
    at = datetime.datetime.strptime(m[1], '%Y%m%dT%H%M%S').replace(tzinfo=datetime.timezone.utc)
    if at < oldest:
        break
    try:
        rows = json.load(open(name))
    except Exception:
        continue
    for r in rows if isinstance(rows, list) else []:
        if not isinstance(r, dict) or r.get('why') not in BY_HAND:
            continue
        key = (r.get('feed'), r.get('uri'))
        if all(isinstance(k, str) and k for k in key) and key not in seen:
            seen.add(key)
            out.append('%s\t%s\n' % key)
# The newest first, and no more than the other end takes.
sys.stdout.write(''.join(out[:500]))
PY
}

send filters < data/filters.json

DELETES="$(hand_deletes)" || { log "ERROR cannot read the dumps in data/"; FAILED=1; }
[ -z "$DELETES" ] || printf '%s\n' "$DELETES" | { send deletes; exit "$FAILED"; } || FAILED=1

exit "$FAILED"
