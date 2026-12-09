#!/usr/bin/env bash
# The receiving end of sync-standby.sh, on the standby. Meant to be the FORCED
# COMMAND of the one key that script uses:
#
#   command="/path/to/accept-standby.sh",restrict ssh-ed25519 AAAA… filters-sync
#
# so that key can do these two things and nothing else, whatever it is asked:
#
#   filters   replace data/filters.json with stdin, if it is a config
#   deletes   delete the posts listed on stdin, "<feed>\t<at-uri>" a line
set -euo pipefail

PROJECT="${FEEDGEN_PROJECT:-$HOME/bsky-feedgen}"
cd "$PROJECT"

TMP=$(mktemp data/.incoming.XXXXXX)
trap 'rm -f "$TMP"' EXIT

case "${SSH_ORIGINAL_COMMAND:-filters}" in
  filters)
    head -c 4194304 > "$TMP"
    if ! python3 -c "
import json, sys
d = json.load(open(sys.argv[1]))
sys.exit(0 if isinstance(d, dict) and isinstance(d.get('feeds'), dict) and d['feeds'] else 1)
" "$TMP" 2>/dev/null; then
      echo "rejected: not a filters.json" >&2
      exit 1
    fi
    if cmp -s "$TMP" data/filters.json; then
      echo "unchanged"
      exit 0
    fi
    cp data/filters.json data/filters.json.prev 2>/dev/null || true
    chmod 644 "$TMP"
    mv "$TMP" data/filters.json
    echo "filters.json updated"
    ;;

  deletes)
    head -c 1048576 > "$TMP"
    if [ ! -s "$TMP" ]; then
      echo "unchanged"
      exit 0
    fi
    # Every line, or none of them. The limit is what keeps a key that can delete
    # single posts from being a key that can empty a feed.
    if [ "$(wc -l < "$TMP")" -gt 500 ]; then
      echo "rejected: more than 500 lines" >&2
      exit 1
    fi
    if grep -qvP '^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}\tat://did:[a-z0-9:._%-]{1,200}/app\.bsky\.feed\.post/[A-Za-z0-9._~-]{1,64}$' "$TMP"; then
      echo "rejected: a line is not a feed and a post" >&2
      exit 1
    fi
    docker compose exec -T "${FEEDGEN_SERVICE:-bsky-feedgen}" node scripts/applyDeletes.js < "$TMP"
    ;;

  *)
    echo "refused" >&2
    exit 2
    ;;
esac
