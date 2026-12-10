# bsky-feedgen

Self-hosted [Bluesky feed generator](https://github.com/bluesky-social/feed-generator) tuned for small boxes — a Raspberry Pi is plenty. Born from migrating a live vinyl-community feed off SkyFeed without losing a single subscriber; generalized so you can do the same.

**What you get over the official starter kit:**

- **[Jetstream](https://github.com/bluesky-social/jetstream) instead of the raw firehose** — lightweight JSON over WebSocket, server-side collection filtering. A fraction of the CPU and traffic; this is what makes a Pi comfortable.
- **SQLite on disk** with a persisted cursor — restarts and reboots lose nothing.
- **Many feeds, one process** — all your feeds share a single Jetstream connection, one database and one tunnel. Each keeps its own patterns, its own moderation list and its own retention window.
- **Hot-reloadable filters in one JSON file** (`data/filters.json`) — regex include/exclude with SkyFeed-compatible semantics, author-DID feeds, GIF/quote-post toggles, moderation-list exclusion. Edit the file; the running service picks it up in ~10 seconds. A broken edit is rejected — the service keeps the previous config and logs the error.
- **Cloudflare Tunnel** in the same compose stack — HTTPS on port 443 with no port forwarding and no public IP.
- **`did:plc` service identity** — the hostname lives in a service entry, not in the DID, so moving domains keeps every feed's URI, likes and subscribers ([DOMAIN-MOVE.md](DOMAIN-MOVE.md)). Includes a script that handles email-2FA accounts.
- **A SkyFeed migration kit** — take over an existing feed in place, keeping its AT-URI, subscribers and likes. Plus a disaster-recovery script, because SkyFeed deletes the live record more readily than you would expect (see below — this one bites).
- **Diagnostics** — `whyNot.ts` explains stage-by-stage why a given post did or didn't get into your feed; `probeCorpus.ts` measures a candidate filter against the posts a feed already holds, before you save it; `probeJetstream.js` measures the lag of all public Jetstream instances (yes, one of them can silently fall an hour behind); `probeWatchdog.ts` proves the ingest still recovers from a connection that dies without saying so.

Everything below assumes Docker + the compose plugin on a 64-bit host (`uname -m` → `aarch64` on a Pi).

## Quickstart (new feed)

```bash
git clone https://github.com/WhyElEss/bsky-feedgen.git
cd bsky-feedgen

cp .env.example .env        # fill in: hostname, publisher DID, service DID
chmod 600 .env
mkdir -p data
cp filters.example.json data/filters.json   # declare your feeds here
sudo chown -R 1000:1000 data   # the service runs as uid 1000, not as root

docker compose up -d --build bsky-feedgen
docker compose logs -f bsky-feedgen
# expect: "filters: my-feed (…) — N include / M exclude patterns, …"
#         "algos: serving 1 feed(s): my-feed"
#         "jetstream: connecting to wss://..."
```

Which feeds exist is decided by `data/filters.json`, not by the environment: every key under `feeds` is one feed, and the key is the record key you publish it under.

The image is built in two stages: dependencies are installed and the TypeScript compiled in the full `node` image, and what ships is `node:*-slim` with the result — about 360 MB instead of 1.3–1.6 GB, with no compiler, yarn cache or build headers inside. The service runs the compiled `dist/index.js` (measured under load: about 240 MiB resident, against about 560 under ts-node); the tools (`yarn purgePosts`, `yarn whyNot`, …) still run through ts-node, so yarn and the dev dependencies stay in the image. The test suites run in either stage, except `test:shell` and `test:adminpds`, whose harnesses use python3 — run those in the build stage (`docker build --target build -t bsky-feedgen:build .`), and `test:config`, which reads files the image deliberately leaves out: mount `Dockerfile`, `.dockerignore`, `docker-compose.yml` and `.env.example` into `/app` read-only.

### Expose it

What the protocol needs is one thing: **a stable public HTTPS address with a valid certificate**, which Bluesky's AppView can call `getFeedSkeleton` on. Nothing here has to be reachable from your LAN, and nothing needs a public IP or a forwarded port.

That address is the only load-bearing use of `FEEDGEN_HOSTNAME`: `setupServiceDid` writes it into your DID document as the `#bsky_fg` service endpoint, and that is where Bluesky will knock. (The `/.well-known/did.json` route uses it too, but only as the `did:web` fallback — with a `did:plc` service identity, which is what this project recommends, that route deliberately answers 404.)

#### Cloudflare Tunnel — the tested path, needs a domain

The tunnel is not part of this project's compose file. It runs from its own folder, `cloudflared-bsky-feedgen`, next to the project folder, and joins the project's network `bsky-feedgen_default` (start the project once first, so the network exists).

1. Cloudflare dashboard → **Networking → Tunnels → Create a tunnel** (type **Cloudflared**). On the environment screen pick **Docker** and copy only the token string after `--token`.
2. Make the folder and its two files:

   ```bash
   mkdir ../cloudflared-bsky-feedgen && cd ../cloudflared-bsky-feedgen
   printf 'TUNNEL_TOKEN="%s"\n' 'ey...' > .env && chmod 600 .env
   cat > docker-compose.yml <<'YAML'
   services:
     cloudflared:
       image: cloudflare/cloudflared:latest
       container_name: cloudflared-bsky-feedgen
       restart: unless-stopped
       command: tunnel --no-autoupdate run
       environment:
         TUNNEL_TOKEN: ${TUNNEL_TOKEN}
       networks:
         - bsky-feedgen_default
       logging:
         driver: json-file
         options:
           max-size: "10m"
           max-file: "5"
   networks:
     bsky-feedgen_default:
       external: true
   YAML
   docker compose up -d
   ```

   The tunnel goes **Healthy**.
3. Add a route (Published application): your subdomain + domain, Service URL **`http://bsky-feedgen:3000`**.
4. Check: `curl https://feed.example.com/xrpc/app.bsky.feed.describeFeedGenerator`

A **named** tunnel needs a domain on your Cloudflare account. This is the configuration this project actually runs on, and the one the rest of the README assumes.

#### Without a domain

A domain is **not** a protocol requirement — a hostname handed to you by a provider satisfies it just as well, as long as it is stable and serves valid HTTPS. Things that fit the shape of this service (a long-running process, a SQLite file on disk, an outbound WebSocket to Jetstream):

- **Tailscale Funnel** — `machine.tailnet.ts.net`, free, stable across restarts;
- **Fly.io** — `yourapp.fly.dev`, with a volume for `data/`;
- any small VPS or PaaS that gives you a fixed subdomain and terminates TLS for you.

Skip the tunnel folder, put whatever that provider gives you in `FEEDGEN_HOSTNAME`, and point it at the container's port 3000. Everything else in this README is unchanged.

**Only the Cloudflare path above is tested here.** The alternatives satisfy the requirement as stated; none of them has been run against this project, so treat them as directions rather than recipes.

**What does not work: Cloudflare quick tunnels** (`*.trycloudflare.com`) and anything else with an ephemeral hostname. The address is not a runtime setting — it is written into your DID document. Changing it is a signed PLC operation needing your main account password and an emailed code, so a name that moves on every restart is unusable, not merely inconvenient.

#### Why a domain is still strongly recommended

Fifteen dollars a year buys exactly one thing, and it is the right one: **freedom to move hosting without touching your feeds' identity.**

- With `did:plc` and your own domain, moving to another machine, another country or another provider is a DNS or tunnel change. The DID does not move, the feed records do not change, and likes and subscribers — which hang off the record's AT-URI — never notice. That is what makes a hot standby on a second box a dashboard action rather than a migration.
- With a provider's hostname you are tied to that provider. Leaving means editing the PLC document: doable, yours to do, but it needs the main account password and an emailed code every time.
- With `did:web` and no domain of your own you would be stuck for good: there the hostname is baked into the DID itself, so moving means a **new DID — a new feed, with no likes and no subscribers.** This is precisely why `setupServiceDid` exists and why `did:plc` is not optional advice when you start on a borrowed hostname.

A Bluesky account is required either way, since it publishes the feed records — but the default `you.bsky.social` is fine. Using a domain as your *handle* is a separate, entirely optional thing.

#### Changing the hostname later

Possible, planned for, and undramatic — **[DOMAIN-MOVE.md](DOMAIN-MOVE.md)** is the runbook. The short version: your DID contains no hostname, so feed records, AT-URIs, likes and subscribers do not move with the domain. Only the `#bsky_fg` service endpoint does, and the trick is to serve both hostnames at once and flip the endpoint in the middle, because Bluesky caches DID documents for a while after the change.

### Service DID (recommended: your own `did:plc`)

Adds a `#bsky_fg` service entry to your account's DID document, so the feed survives future domain moves. Needs your MAIN account password (not an app password) and a code sent to the account email; email-2FA sign-in codes are handled.

```bash
docker compose run --rm bsky-feedgen yarn setupServiceDid
```

### Publish

```bash
docker compose run --rm bsky-feedgen yarn publishFeed
# recordName must equal the feed's key in data/filters.json
```

Run it once per feed. A feed whose record key has no entry in `filters.json` is not served, and a feed in `filters.json` with no published record is simply never asked for.

## Migrating a feed from SkyFeed (keep your subscribers)

Subscriptions and likes reference the feed's **AT-URI** (`at://<your-did>/app.bsky.feed.generator/<rkey>`). Keep the rkey — keep the audience. The plan:

> ### Read this before you touch SkyFeed
>
> **Two different SkyFeed actions delete your live record: the "unpublish" button, and removing the feed from the builder list.** The second one is not obvious and there is no warning. There is no safe way to "tidy up in SkyFeed first".
>
> Deleting the record also makes the PDS garbage-collect its **avatar blob**, so a later restore cannot reuse the old blob reference — it has to re-upload the image bytes. **Save the record JSON *and* the avatar image before you start.**
>
> So: repoint first, then leave the orphaned SkyFeed entry alone forever.

**Back up first** — one command per feed, before anything else:

```bash
PDS=https://<your-pds>; DID=<your-did>; RKEY=<rkey>
curl -s "$PDS/xrpc/com.atproto.repo.getRecord?repo=$DID&collection=app.bsky.feed.generator&rkey=$RKEY" \
  > data/feed-record-backup-$RKEY.json
CID=$(python3 -c "import json;print(json.load(open('data/feed-record-backup-'+'$RKEY'+'.json'))['value']['avatar']['ref']['\$link'])")
curl -s "$PDS/xrpc/com.atproto.sync.getBlob?did=$DID&cid=$CID" > data/feed-avatar-$RKEY.bin
```

Then:

1. Find your feed's record: `https://<your-pds>/xrpc/com.atproto.repo.listRecords?repo=<your-did>&collection=app.bsky.feed.generator`. The rkey is the last URI segment — SkyFeed's are 13-character TIDs rather than readable names. Use it as the feed's key in `data/filters.json`.
2. Port your SkyFeed blocks: the positive regex block → `includePatterns`, each inverted block → an entry in `excludePatterns`, a `did` input block → `includeDids`, a "remove by list" block → `excludeListUri`, `firehoseSeconds` → `retention`. Copy each block's `target` onto the pattern. Replies and reposts need nothing (dropped automatically / never indexed).
   **Strip the leading `(?i)`** from SkyFeed patterns — it is Python/Go syntax and a `SyntaxError` in JS under the `u` flag, so the service will not start. The default `iu` flags already make patterns case-insensitive.
3. Run the stack (steps above, including `setupServiceDid`) and let the database fill for a day — until then SkyFeed keeps serving the feed; there is no downtime window.
4. Flip the record: `docker compose run --rm bsky-feedgen yarn repointFeed <rkey>` — copies the original and its avatar to `data/record-backup-<stamp>/`, changes only its `did` to your service DID (name, description, avatar, createdAt stay), drops the `skyfeedBuilder` block, and makes you type the rkey before writing.
5. Verify: `curl "https://public.api.bsky.app/xrpc/app.bsky.feed.getFeedGenerator?feed=at://<did>/app.bsky.feed.generator/<rkey>"` → `"isOnline": true, "isValid": true`, likeCount intact.
6. Leave the feed alone in SkyFeed. Do not tidy it up.

If the record does get deleted anyway:

```bash
docker compose run --rm bsky-feedgen yarn restoreFeed <rkey>
```

It recreates the record at the same rkey from `data/feed-record-backup-<rkey>.json`, re-uploads the avatar from `data/feed-avatar-<rkey>.bin`, carries over everything else the record held, and points it at your service in the same write. It writes only where the PDS says there is no record. Subscribers' pins and likes live in *their* repos and survive the outage — move fast and most of the audience never notices. Expect feed *search* to take longer to recover than the feed itself.

## Filters

`data/filters.json`, hot-reloaded. See `filters.example.json` for the shape:

```json
{ "feeds": { "<rkey>": { …config… }, "<rkey>": { … } } }
```

Per feed:

| Key | Meaning |
|---|---|
| `includePatterns` | post enters the feed if ANY pattern matches |
| `excludePatterns` | ...and NO pattern matches |
| `includeDids` | author allowlist — a feed of everything one or more accounts post. Works alone (no patterns needed) or together with them |
| `excludeListUri` | optional `at://` URI of a Bluesky list; members' posts are dropped (refreshed hourly; feeds sharing a list share the fetch) |
| `gifPosts`, `quotePosts`, `selfLabeledPosts` | `allow` \| `exclude` \| `only` |
| `mediaPosts` | `allow` (default) \| `exclude` \| `only` — posts carrying the author's own pictures or video. A link preview does not count, and neither does a GIF from the picker, which is one |
| `bridgedPosts` | `allow` (default) \| `exclude` \| `only` — posts federated in from the fediverse by [Bridgy Fed](https://fed.brid.gy). Detected on the record, which stamps `bridgyOriginalUrl`/`bridgyOriginalText`, **not** on the handle: the filter never sees a handle, and a bridge whose handle fails to resolve appears as `handle.invalid` rather than `<user>.<instance>.ap.brid.gy` |
| `moderationLabels` | optional list of label values, e.g. `["porn", "sexual"]` — posts that **Bluesky's moderation service** has labelled with any of them are not served. See [Moderation labels](#moderation-labels) |
| `pinnedPost` | optional `at://` URI of a post to serve first, with the client's **Pinned** badge — see below |
| `retention` | `{"type":"hours","value":72}` or `{"type":"count","value":500}` — how much of this feed is kept |
| `displayName` | comment only; the name users see lives in the published record |

Each pattern is `{ "pattern": "...", "target": "...", "flags": "iu", "comment": "..." }`. `target` picks what the pattern is tested against and mirrors SkyFeed's block targets:

| `target` | Matches against |
|---|---|
| `text` | the post text only |
| `text\|alt_text` | text + image/video alt text — **default for include** |
| `text\|alt_text\|link` | the above + external card URL/title/description and link facets — **default for exclude**; catches bots whose only stable signal is a link domain |

A feed needs at least one `includePattern` or one `includeDid`; one with neither is refused rather than matched against the whole firehose. Replies are always dropped. A post matching several feeds is stored once per feed, so each feed's retention prunes independently.

A key that is not in this table, on a feed or on a pattern, is refused when the file is saved from `/admin` and named in the log when it is edited by hand — a misspelt `excludePattern` used to be ignored in silence. Keys starting with `_` are notes and may hold anything. Saving from `/admin` also runs every changed pattern against text built to make a bad one stall, and refuses one that does: it would stall the ingest too.

Adding or removing a **feed** requires a restart (the routing table is built at startup); editing an existing feed's config is picked up live. The service warns in the log if a hot reload introduces a feed it cannot route.

Test a config without touching the service:

```bash
yarn test:filters                      # runs against filters.example.json
FEEDGEN_FILTERS_PATH=./data/filters.json npx ts-node scripts/testFilter.ts   # ...or your real one
yarn test:gc                           # retention logic, throwaway database
yarn test:pinned                       # pinned post, throwaway database
yarn test:labels                       # moderation labels, in-memory database, no network
```

### Moderation labels

```json
"moderationLabels": ["porn", "sexual", "nudity"]
```

`selfLabeledPosts` only sees what the **author** declared, because that is the only label inside the post record. Most adult content is not self-labelled: Bluesky's moderation service (`did:plc:ar7c4by46qjdydhdevvrndac`, an image classifier plus human moderators) labels it afterwards — often within seconds — and that label never travels on the firehose.

So the service follows the labeler directly, for every feed, whether or not any feed uses it:

- **its stream**, `com.atproto.label.subscribeLabels` on `mod.bsky.app` — around 66 000 labels a day; the ones on posts this box stores are written to `post_label`, the rest dropped. The stream keeps its own cursor in `label_state`, not `sub_state`, which holds only Jetstream cursors;
- **one question per stored post**, `com.atproto.label.queryLabels`, a minute after it arrived, batched 50 at a time. That catches a label issued before the post reached this box, and every post already stored when the feature first runs.

A feed that names a value simply **does not serve** a post carrying it: the filter is in the feed query, so a page still holds `limit` rows. Nothing is deleted. Remove the value — or have Bluesky withdraw the label on appeal, which arrives as a negation on the stream — and the post is back on the next request. The pinned post is exempt. Labels on **accounts** are not followed: Bluesky's own clients hide a post for a label on the post, while an adult label on an account blurs only its avatar and banner; per-feed account moderation is what `excludeListUri` is for.

Measure before choosing values. On a music feed the classifier mostly finds **album art** — nudity on a 1970s sleeve is ordinary, and the labeler is right about the picture and wrong about what the feed is for.

In `/admin` the control shows each value with the number of this feed's stored posts that carry it, so switching one on says what it will hide before you save; whyNot reports a post as *hidden* and names the label; the Status tab shows whether the stream is connected and when the last label arrived.

### Pinned post

```json
"pinnedPost": "at://did:plc:xxxxxxxxxxxxxxxxxxxxxxxx/app.bsky.feed.post/yyyyyyyyyyyyy"
```

The post is served first on the feed's first page, tagged
`app.bsky.feed.defs#skeletonReasonPin`, which the AppView turns into
`#reasonPin` and the client draws as a **Pinned** badge. A welcome post, the
feed's rules, a link to the contributor list.

Worth knowing:

- **It is a hot-reloaded config value, not code.** The handler reads it per
  request, so changing or removing the pin takes effect on the next reload
  (~10s after saving `filters.json`) with no restart and no rebuild.
- **The post does not have to belong to the feed.** Nothing is validated
  against the filters, or against the DB — the skeleton just names a URI and
  the AppView hydrates it. A rules post that no `includePattern` would ever
  match works fine.
- **It appears exactly once.** If the post also matches the feed normally, it
  is suppressed from its chronological position while pinned, and returns
  there when the field is removed.
- **The page keeps its size.** With a pin, one fewer row is read from the
  database, so a `limit=30` request still answers with 30 items. `limit=1` is
  served without the pin, since the page would otherwise carry no row to build
  a cursor from.
- **A dead URI fails silently.** Typos in the shape (a `bsky.app` link, a wrong
  collection) are rejected on load with an error in the log and the previous
  config kept. But a well-formed URI pointing at a deleted or blocked post is
  dropped during hydration: the item just does not appear, and nothing is
  logged. If a pin does not show up, check the post is still live.

## Operations

```bash
# why is/isn't a post in the feed?
docker compose run --rm bsky-feedgen yarn whyNot "https://bsky.app/profile/<handle>/post/<rkey>"

# run the cleanup automatically whenever filters or the moderation list change
# (host cron, every 5 min; see the notes below before enabling)
*/5 * * * * NTFY_TOPIC=your-topic /bin/bash /path/to/cron-tasks/auto-purge.sh

# say so when the feed's public address stops answering
# (cron on a DIFFERENT machine: a box that is down cannot report it)
*/5 * * * * NTFY_TOPIC=your-topic WATCH_URL=https://feed.example.com/xrpc/app.bsky.feed.describeFeedGenerator /bin/bash /path/to/cron-tasks/watch-feed.sh

# say so when this box stops taking in new posts (cron on EVERY box that ingests)
*/5 * * * * NTFY_TOPIC=your-topic WATCH_INGEST_NAME=primary /bin/bash /path/to/cron-tasks/watch-ingest.sh

# keep a standby box in step: filters.json, and posts deleted by hand
*/10 * * * * STANDBY=user@standby.example STANDBY_KEY=/path/to/key /bin/bash /path/to/cron-tasks/sync-standby.sh

# measure a candidate pattern against what a feed already holds, before saving it
docker compose run --rm bsky-feedgen yarn probeCorpus --feed <rkey> --pattern '\bscreen\s?shots?\b'
docker compose run --rm bsky-feedgen yarn probeCorpus --feed <rkey> --spec /data/probe.json

# clean junk out of a feed (dry run unless you add --apply)
docker compose run --rm bsky-feedgen yarn purgePosts --rejected   # what the current filters would no longer accept
docker compose run --rm bsky-feedgen yarn purgePosts --blocked    # authors now on the moderation list
docker compose run --rm bsky-feedgen yarn purgePosts --author @someone.bsky.social
docker compose run --rm bsky-feedgen yarn purgePosts --uri "https://bsky.app/profile/<handle>/post/<rkey>"

# feed serves stale posts? measure Jetstream instance lag, switch instance in .env
# (it connects WITHOUT a cursor: a host that serves live posts but has stopped
#  replaying from yours still looks healthy here — watch-ingest.sh catches that)
docker compose run --rm bsky-feedgen node scripts/probeJetstream.js

# feed stopped filling with the service still running? prove the reconnect works
docker compose run --rm bsky-feedgen yarn probeWatchdog

# retro-capture posts after widening filters: stop, rewind cursor, start —
# Jetstream replays the window; duplicates are impossible (INSERT ... ON CONFLICT DO NOTHING).
#
# Three things to know first:
#  * The cursor belongs to the subscription endpoint, NOT to a feed. Every feed
#    this instance serves replays together. Rewinding past the point a feed's
#    own content already reaches backfills that feed with older posts. The
#    dangerous case is a count-retention feed: the backfill competes with live
#    posts for the window and can evict them.
#  * Jetstream's playback buffer is finite (order of a day). A cursor older than
#    the buffer is NOT honoured — the stream silently starts at the oldest
#    retained event, so you may backfill far less than you asked for. Verify
#    what actually landed; the cursor value alone will not tell you.
#  * Rows carry the event's own timestamp, so replayed posts land in their true
#    position in the feed rather than on top of it. Rewinding further back than
#    a feed's retention window therefore achieves nothing.
docker compose stop bsky-feedgen
docker compose run --rm --no-deps bsky-feedgen node -e "
  const db=require('better-sqlite3')('/data/db.sqlite');
  db.prepare('update sub_state set cursor=? where service=?')
    .run(Date.parse('2026-07-29T11:00:00Z')*1000,
         process.env.FEEDGEN_SUBSCRIPTION_ENDPOINT)"
docker compose start bsky-feedgen

# replace a feed's avatar (name the rkeys, or omit them for every feed that has a logo file)
cp new-logo.png data/feed-logo-<rkey>.png
docker compose run --rm bsky-feedgen yarn setFeedAvatar <rkey>

# edit a feed's description (everything else on the record is carried over)
$EDITOR data/feed-description-<rkey>.txt
docker compose run --rm bsky-feedgen yarn setFeedDescription <rkey>

# full backup: database, project (with .env), data/, feed records, PLC document,
# docker state and a checksum manifest. Service keeps running.
# NOTE: runs on the host, not inside the container — it drives docker itself.
bash scripts/backupAll.sh ~/backups

# just the database, without stopping the service (consistent snapshot of a live SQLite file)
docker compose exec bsky-feedgen node -e "
  const D=require('better-sqlite3');
  new D('/data/db.sqlite',{readonly:true}).backup('/data/_bk.sqlite')
    .then(()=>process.exit(0)).catch(e=>{console.error(e);process.exit(1)})"
mv data/_bk.sqlite ~/backup.sqlite
```

`backupAll.sh` takes everything you would need to rebuild the box: the database (through SQLite's own backup API, so the copy is consistent rather than a torn read of a live file), the project tree **including `.env`**, all of `data/` — filters, logos, avatar blobs, record backups — every feed record as currently published, the service DID's PLC document, the resolved docker state, a generated `RESTORE.md` and a `SHA256SUMS` manifest. The service stays up throughout. It picks the first compose service by default; set `FEEDGEN_SERVICE` if yours is ordered differently, and note it needs root for any part of `data/` that does not belong to whoever runs it. **The output contains secrets** — `.env` and the expanded compose config — so keep it somewhere private.

### Editing the config from outside

`validateFilters(raw)` checks a candidate and returns the compiled feeds, or throws with the offending path. `writeFilters(raw)` validates and then persists it — to a temporary file in the same directory, renamed into place, so a reader either sees the old config or the new one and never a half-written file. Hand-editing survives a torn read (the reload just fails and the previous config is kept); something saving on every keystroke would not.

Set `FEEDGEN_ADMIN_PORT` to expose a small read/validate API — `GET /admin/filters`, `POST /admin/filters/validate`. It is a **separate listener** from the feed API, bound to `127.0.0.1` unless you set `FEEDGEN_ADMIN_HOST`, and it does not exist unless you configure the port. Reach it over an SSH tunnel. It has no write endpoint: writing over HTTP exists only on `/admin`, behind a login.

### The admin UI

Set `FEEDGEN_ADMIN_UI="on"` and the service also serves a password-protected page at **`/admin` on the public app** — the same app your tunnel points at, so it is reachable wherever your feed is. It shows what the box is doing: ingest lag per Jetstream cursor, stored posts and time span per feed, the retention and pattern counts each feed is running, and the digest and mtime of `filters.json`. Everything on it is read-only unless you set `FEEDGEN_ADMIN_MODE=rw`, which is what enables the writes: saving `filters.json`, editing a feed's record on the PDS, creating a feed, pinning a post — and deleting one.

**One rule runs through the whole page: everything on it is about the feed selected in the picker and nothing else** — every control, every measurement, every list, including the ones whose subject looks box-wide. The Activity card's sweeps are a good example of how that can go wrong quietly: a sweep the safety cap refused belongs to one feed, and listing another feed's refusal under this feed's heading is that feed's business wearing the wrong title, however clearly the row names it. Where the other feeds are worth showing at all they appear as a fold-out list under the answer — never in prose, never in a heading.

**Delete a post** (Lab tab) removes one post from the feed selected in the picker — the whole page is scoped to that feed, and this is no exception. Resolve shows whose post it is and what it says, so the link can be checked first; Delete then removes it, immediately and with no undo. It touches no filter and nothing needs saving, and the removal lands in a `purged-*.json` dump beside the database so it shows on the Activity tab like every other removal. The destructive button stays disabled until Resolve has answered, and is disarmed again by editing the field or switching feeds — what it sends is the resolved `at://` URI, so what leaves is what was on screen. The other feeds appear only as a fold-out list under the answer, exactly as they do in the whyNot panel: rkey, name, in the database or not, opened by itself only when one of them is holding the same post. Nothing about them is said in prose, and the button does not touch them — switching the picker and repeating is how they are dealt with.

Putting an admin surface on a public hostname is a real decision, so the guard rails are not optional:

```bash
yarn adminPassword        # prompts twice, prints the .env lines
```

* the password is stored only as a scrypt hash, and hashing is async so a login cannot stall the ingest loop it shares a process with;
* **with `FEEDGEN_ADMIN_UI=on` and no valid hash, the service refuses to start.** An unauthenticated admin page on a public hostname is the one failure this must not have, and refusing to boot is the only version of it nobody misses;
* sessions live server-side, the cookie carries a random token and nothing else, and it is `HttpOnly`, `SameSite=Strict`, scoped to `/admin`, and `Secure` whenever the request arrived over HTTPS;
* **a sign-in lasts 30 days from the moment it happened**, however much or little it is used — there is no idle timeout, which made every occasional visit a full password-and-code login, and use does not extend it, so a stolen cookie is worth 30 days at most. **Security** lists every signed-in browser with a button to sign any of them out, or all but this one. Sessions are kept in `data/admin-sessions.json` (mode 600) so a rebuild does not sign you out; that file holds a SHA-256 of each token, never the token, because it travels in every backup. A new password hash or a changed `FEEDGEN_ADMIN_TOTP_SECRET` voids every session, and turning two-factor on from the page signs out every other browser;
* failed logins are rate limited per client address (per /64 for IPv6) and globally, and an attempt counts from the moment it arrives, so sending many at once buys nothing. The global limit does not apply to an address that is already signed in, so a stranger cannot lock you out of your own page;
* the page loads no external resource, so its Content-Security-Policy forbids everything but its own inline style and script, and `frame-ancestors 'none'` keeps the login form out of an iframe.

#### Two factors, optionally

**Turn it on from the page**: sign in, go to **Security**, press *Set up two-factor*, add the secret to your authenticator, and confirm with a code. Ordinary TOTP (RFC 6238), so any app works. It takes effect immediately — no restart — and turning it off again asks for the password *and* a current code, so a hijacked session cannot quietly remove it, and those attempts are limited like a login.

That secret lives in `data/admin-totp.json` (mode 600), not in `.env`, and the difference is deliberate. The **password** must exist before the service is ever public: set through a UI, a fresh install would offer an unprotected setup page on a public hostname and whoever found it first would own the box. A **second** factor has no such window — only someone already signed in can add one — so it can be a button, and therefore has to live where the container can write. `data/` is mounted; `.env` is not.

`FEEDGEN_ADMIN_TOTP_SECRET` still works for headless setup and wins if set; the page then says so instead of offering a button that could not write it.

```bash
yarn adminTotp            # for the .env route: prints the secret and the line
```

The page shows a QR code, with the secret underneath for anything that cannot scan. `yarn adminTotp` prints only text, since a terminal is a poor place for a QR — and it prints the code your app should be showing at that moment, so a clock problem surfaces during setup rather than at the login screen.

The QR costs one dependency, `qrcode-generator` — chosen because it pulls in **nothing** transitively, where the popular `qrcode` brings a CLI argument parser and its dependencies along for a feature nobody here uses. It supplies the matrix; `src/adminQr.ts` turns that into a single-path SVG, which is about 17 KB against the 33–57 KB the ready-made renderers produce for a URI this long. Note that a wrong QR could not lock anyone out even so: enrolment completes only on a code that matches the secret the server holds, so a bad image simply fails to enrol.

Three details that separate a working second factor from a decorative one, all covered by `yarn test:admintotp`:

* the window is **one step either side** — ±30 s of clock skew, no more. A wide window is how TOTP quietly stops being a second factor;
* **a code works once.** The step it came from is remembered, across a restart too, so a code read over your shoulder or left in a proxy log is refused for the rest of its window;
* the code is checked **after** the password, never before, so a wrong password reveals nothing about it.

**TOTP needs the server clock to be roughly right** — check `timedatectl` says the clock is synchronised before turning it on. **Locked out?** `rm data/admin-totp.json` and the password alone works again, with no restart. If it came from `.env`, delete the line there and restart instead.

A secret that becomes unreadable refuses logins rather than quietly dropping to one factor, and the error names the file to delete — silently serving with less protection than you configured is the failure nobody notices.

`FEEDGEN_ADMIN_USER` sets the account name the form must match (default `admin`). It is one account, not a user list: a wrong name and a wrong password give the same answer, so it opens no way to enumerate users.

`FEEDGEN_BOX_NAME` labels the box in the UI, and `FEEDGEN_ADMIN_MODE` (`readonly` by default, or `rw`) says whether this box is the one whose config may be edited: every change made from the page is refused unless it is `rw`.

**If you run a standby, leave `FEEDGEN_ADMIN_UI` unset on it.** It runs the same image from the same tree and answers on its own hostname, so a `.env` copied from the primary is all it takes to publish a second login page — and, in `rw` mode, to let someone edit a config that the next sync will overwrite. `yarn test:adminauth` covers the refusals: the guard, the rate limiter, session expiry, cross-origin posts, and that the snapshot carries no secret.

`validateFilters(raw)` in `src/filter.ts` checks a candidate config and returns the compiled feeds, or throws with the offending path — `feeds["abc"].includePatterns[2]: …`. It does **not** install what it validated, so anything editing the config from outside (an admin UI, a pre-commit hook, a deploy check) can ask whether an edit is valid before writing it to disk, instead of writing it and reading the log. `yarn test:validate` covers the error messages and that property.

`auto-purge.sh` runs that cleanup for you. It watches the two things that decide what belongs in a feed — the hash of `data/filters.json`, and, for each feed, a hash of the DID set its moderation list actually hydrates — and when one changes it runs *only the mode that change implies*: an edited filter triggers `--rejected`, a new blocklist entry triggers `--blocked`. That split matters, because `--rejected` re-hydrates every stored post from the AppView and has no business running just because you blocked somebody. The hash checks are cheap and run on the host; a container only starts when something really changed. A sweep that failed is kept and tried again on the next run, and only one run goes at a time. A list that cannot be read is treated as unchanged and holds nothing else up.

**The safety limit is the point of the design.** A valid-but-wrong regex — a `.` you meant to escape, a lost anchor — passes hot-reload validation and would quietly empty the feed. So every trigger runs a dry run first, and applies only if the count is under both an absolute cap (`AUTO_PURGE_MAX_ABS`, default 25) and a proportional one (`AUTO_PURGE_MAX_PCT`, default 5% of stored rows), whichever is smaller — and never below a floor of `AUTO_PURGE_MIN_ABS` (default 5). **The floor is not a detail on a small feed: it is the difference between the cleanup working and not.** "Is this share of the feed suspicious?" stops meaning anything below about twenty rows — at 7 stored posts, 5% floors to zero and the cap becomes a single row, so an ordinary two-row correction is refused forever while nothing at all is wrong with it. A runaway regex that would take the whole feed is still over the floor and still withheld. The same limit goes to the delete itself (`purgePosts --max`), which works the list out again and refuses if it has grown since. Over the limit, nothing is deleted: the run is recorded in `auto-purge.withheld` and a notification goes out for a human to look. Set `NTFY_TOPIC` to get those pushes; leave it unset and it only logs. They go to [ntfy.sh](https://ntfy.sh) unless `NTFY_URL` names another server, here and in the other host scripts. Each reason is repeated at most every six hours, and one does not silence another. Keep messages short — an ntfy topic is readable by anyone who knows its name. Run it on each box independently; there is no cross-machine ordering to get wrong.

`watch-feed.sh` asks the public address whether the service answers, and reports after two misses in a row, then at most every six hours, and once when it is back. It needs a machine other than the one it watches.

`watch-ingest.sh` covers what that cannot see: a service that answers perfectly well while nothing new comes in. It reads the newest Jetstream cursor from the database (inside the container, so the host needs no `sqlite3`) and compares it with the clock; past ten minutes (`WATCH_INGEST_MAX_AGE`, seconds) twice in a row, it reports, naming the box (`WATCH_INGEST_NAME`), then at most every six hours, and once when ingest moves again. A cursor it cannot read is reported the same way. It found its reason on a day when a Jetstream host accepted the connection but stopped replaying from one cursor: the subscription reconnected every minute for hours, the public address answered, two boxes on the same host agreed with each other, and a probe without a cursor called the host healthy. Run it on every box that ingests; the project is found next to `cron-tasks/` or named in `WATCH_INGEST_PROJECT`.

`sync-standby.sh` sends two things to a second box: `filters.json`, and the posts deleted by hand in the last week (the delete button, `purgePosts --uri` and `--author`). Sweeps are not sent — the standby runs its own. The other end is `accept-standby.sh`, meant as the forced command of the key used, so that key can do these two things and nothing else: `command="/path/to/accept-standby.sh",restrict ssh-ed25519 …`. It takes a config only if it is one, and at most 500 posts at a time.

`probeCorpus` answers the question every filter edit starts with: *how many stored posts would this take, and which ones?* Give it one `--pattern` or a `--spec` file listing several, and it reports each candidate's hit count, the substring it matched and the caption it matched in, plus whether a sweep that size would be withheld by the caps above. Three things in it are there because they were learned the hard way. It searches the same haystack the service does, **alt text included** — the offender is often a post with no text at all. `--against <substring>` names a live exclude block by its comment and reports anything that rule catches which your candidates do not, because a widened pattern that quietly drops an arm is a regression nothing else would tell you about. And a spec can carry `mustSurvive` / `mustDie` lists, which is how you find out that the tag you were sure meant "artwork" is one photographers use: the tool exits non-zero when an expectation is not met, so it is usable in a script. What it cannot do is the standing limit of measuring against stored posts — it can size a narrowing or an exclude exactly, and it can say nothing at all about what a *widened include* would newly let in, because those posts were never stored. Flags default to `iu`, the same as in `filters.json`: a rule anchored to a line needs `--flags imu` here and `m` in the block it goes into.

`captureFirehose.js` is the other half of that measurement, and the half a stored corpus cannot give you. Replaying your own feed can size an *exclude* exactly — but the posts a widened *include* would newly admit were never stored, so there is nothing to replay. Set `CAP_MATCH` to a research prefilter **deliberately much broader than any candidate you are considering**, point `CAP_OUT` at a mounted directory, run it detached, and come back to a JSONL file of whole records you can replay through `filter.ts` offline. Expect it to be slow going: about 3300 posts a minute arrive on `app.bsky.feed.post`, a narrow subject is well under 1% of that, and the thing you are actually hunting — genuine posts your include is missing — turns up in single figures over a night. Stage the output somewhere that survives a reboot; `/tmp` does not, and an overnight capture cannot be re-taken.

`hoistPatterns` finds a cheap and completely safe rewrite that alternations in this kind of config tend to need. `\bA|\bB|\bC` and `\b(?:A|B|C)` mean the same thing — `\b` is zero-width, so it is evaluated at the same position whichever branch follows — but the first makes the engine test the word boundary once per *branch* and the second once per *position*. On real configs that measured 1.9x on a five-branch block and 14x on a fifteen-branch one. Run it against a filters file for a report; add `--out` to write a candidate, and `--verify <capture.jsonl>` to prove the two are equivalent over a real firehose sample — it compares the whole-chain verdict **and the reason string**, which carries the word that fired and is what would move if a rewrite reordered branches. Only consecutive runs are folded, in place, so branch order never changes. Where the speed-up is actually felt depends on which side it is on: the include runs first and returns early, so hoisting an include block is felt on every post the firehose delivers, while hoisting an exclude is felt only on the posts a feed collects, on `purgePosts --rejected` replays and on the Lab's counting.

`purgePosts` exists because the service only ever *adds* rows. Tightening a filter stops new junk but leaves what is already indexed; adding someone to the moderation list blocks their future posts but not their past ones. Both cleanups used to mean writing a one-off script — this is that script, kept. `--rejected` replays the live filter over everything stored and removes whatever the current config would no longer accept (narrow it with `--reason <substring>` when you have just edited one pattern and only want its casualties); `--blocked` catches up on moderation-list additions; `--author` and `--uri` are the blunt instruments. Verdicts come from `src/filter.ts`, the same code the service and `whyNot` use, so this cannot drift from what is actually being served. Every mode is a dry run that prints what it found; `--apply` snapshots the database and writes a JSON dump of the deleted rows next to it before touching anything.

`probeWatchdog` answers a question the logs cannot: *if the connection died right now, would anything notice?* A dropped link does not always produce a socket event — when the peer sends neither FIN nor RST the connection sits half-open, `'close'` never fires, and a subscription that reconnects only on `'close'` will sit there healthy and idle forever. That is not hypothetical; it cost this project 10.5 hours of ingest, with the process up the whole time and its hourly housekeeping still logging on the dot. The probe brings its own WebSocket server and runs two phases against one subscription: first the server talks, and nothing may be cut, because a watchdog that churns a working connection is worse than no watchdog; then the server goes silent **without closing anything**, and the reconnect must happen anyway. It takes a little over two minutes and exits non-zero if either half fails. Run it after touching anything in `src/subscription.ts` — the reconnect path is the one piece of this service that no amount of normal traffic will ever exercise.

`setFeedDescription` is the same idea for the description: it reads the new text from `data/feed-description-<rkey>.txt`, checks it against the lexicon's 300-grapheme / 3000-byte limits *before* asking for a password, shows you a before/after and makes you type the rkey to confirm, copies the record to `data/record-backup-<stamp>/`, then writes with `swapRecord` so a concurrent edit fails the write instead of being silently clobbered. It retries 5xx — the PDS does occasionally return a bare 500 on a payload it has no reason to reject. Note that it changes the description and nothing else: a record update makes the AppView reingest and serve the new text within minutes, but it will **not** move the feed in feed search — ranking there is a separate structure. That was tested; don't reach for this expecting it.

`setFeedAvatar` touches only the record's `avatar` field — name, description, `createdAt` and the AT-URI are carried over, so likes and subscribers are untouched. It validates every image before asking for your password, does the whole set behind one login (email 2FA makes per-feed logins tedious), copies the outgoing record *and* its avatar blob to `data/record-backup-<stamp>/` — if that copy cannot be made, nothing is written — and then refreshes `data/feed-record-backup-<rkey>.json` and `data/feed-avatar-<rkey>.bin` so `restoreFeed` keeps matching what is actually live. PNG or JPEG, under 1 MB — the lexicon accepts nothing else.

> **If you write your own tooling against records with blobs, read this.** The XRPC client does not hand a record's blob back in wire shape: `record.avatar` comes back as a `BlobRef` whose `.ref` is a `CID` instance, so `record.avatar.ref.$link` is `undefined` — and an optional chain off it evaluates to nothing *without throwing*. Read the CID with `JSON.parse(JSON.stringify(blob)).ref.$link` (or `blob.ref.toString()`). Here that silence cost a real image: the blob-backup step logged no error while writing no file, and the PDS garbage-collected the displaced avatar within minutes of it losing its last reference.
>
> A second trap in the same code path: `agent.com.atproto.sync.getBlob` fails against `bsky.social`, which answers with a **302 to the account's real PDS host** that the XRPC client does not follow. Fetch the blob over plain HTTP with redirects enabled instead. Set `PDS_URL` if you are not on `bsky.social`.

## Moving the tunnel to its own folder

Up to this change the tunnel was a second service, `cloudflared-bsky-feedgen`, in this project's `docker-compose.yml`. It now runs from its own folder, so the project and the tunnel are separate compose projects. An existing install moves over like this; the public address is down for the few seconds between steps 2 and 3:

1. Make the `cloudflared-bsky-feedgen` folder as in **Cloudflare Tunnel** above, with the `TUNNEL_TOKEN` line from the project's `.env`. Do not start it yet.
2. `docker rm -f cloudflared-bsky-feedgen` (the old container has the same name).
3. In the new folder: `docker compose up -d`. The tunnel's route stays `http://bsky-feedgen:3000`.
4. Pull the project and remove `TUNNEL_TOKEN` from its `.env`. The next `docker compose up -d` there recreates `bsky-feedgen` once, because its environment changed; until then the old container keeps running with the token it was started with.

## Upgrading from the `feedgen` service names

The project was called `homespun-feedgen`. Its compose project, service, image and containers are now all `bsky-feedgen`, and the nightly backup script is `bsky-feedgen-backup.sh`, writing `bsky-feedgen-<stamp>` bundles. The `FEEDGEN_*` settings in `.env` are unchanged. An existing install moves over like this:

1. **Before** pulling, stop and remove the old containers with the old files: `docker compose down`. `data/` is a plain folder and is not touched.
2. Pull, then `docker compose up -d --build`.
3. In the tunnel's route, change the Service URL from `http://feedgen:3000` to **`http://bsky-feedgen:3000`**. Until you do, the tunnel cannot find the service. To have no gap at all, add `feedgen` as a network alias of the `bsky-feedgen` service in `docker-compose.yml` for the time between steps 2 and 3, and remove it afterwards.
4. In your crontab, replace `feedgen-backup.sh` with `bsky-feedgen-backup.sh`. Existing `feedgen-<stamp>` bundles are no longer counted or pruned. Rename them to `bsky-feedgen-<stamp>` to keep them in the rotation.

## Upgrading to the non-root image

The container used to run as root and left root-owned files in `data/`. It now runs as uid 1000, and stops at startup with the command to run if it cannot write there. Do it while the service is stopped:

```bash
docker compose build --pull bsky-feedgen
docker compose stop bsky-feedgen
sudo chown -R 1000:1000 data
docker compose up -d bsky-feedgen
```

`docker-compose.yml` now publishes port 3000 to the machine itself only. If something of yours used it over the LAN, reach it through the tunnel instead.

## Upgrading from a single-feed install

Releases before multi-feed support ran one feed named by `FEEDGEN_SHORTNAME`. To upgrade:

1. **Keep `FEEDGEN_SHORTNAME` set to its current value** while you upgrade. Database migration `002` files every existing row under that name, and it is also the key a legacy-shaped `filters.json` is read as. Get it wrong and your posts end up filed under a feed nobody serves.
2. Rewrite `data/filters.json` into the `{"feeds": {...}}` shape, using that same value as the key. A legacy flat config still loads (with a warning), so this can happen after the upgrade rather than during it.
3. Rehearse the database migration on a copy before running it for real:
   ```bash
   docker compose stop bsky-feedgen
   cp data/db.sqlite data/rehearsal.sqlite
   docker compose run --rm -e FEEDGEN_SQLITE_LOCATION=/data/rehearsal.sqlite \
     bsky-feedgen yarn checkMigration
   rm data/rehearsal.sqlite*
   docker compose start bsky-feedgen
   ```
   It prints the resulting schema, the row count per feed, and fails loudly if the row count changed.
4. `yarn migrateFeed` and `yarn restoreFeed` were replaced by `yarn repointFeed <rkey>` and `yarn restoreFeed <rkey>`, which take the feed as an argument instead of reading `FEEDGEN_SHORTNAME`. The new `restoreFeed` re-uploads the avatar from `data/feed-avatar-<rkey>.bin` rather than reusing the old blob reference — the old reference is dead once a record has been deleted.

## Credits

Built on the official [bluesky-social/feed-generator](https://github.com/bluesky-social/feed-generator) starter kit (MIT). Jetstream event format per the [official README](https://github.com/bluesky-social/jetstream). A thank-you to [SkyFeed](https://skyfeed.app) — where the feed this project was extracted from spent its first years.

MIT, see [LICENSE](LICENSE).
