import WebSocket from 'ws'
import { Database } from './db'
import { matchingFeeds, getExcludeListUris } from './filter'
import { pruneFeeds, GC_INTERVAL_MS } from './gc'
import { fetchListMembers } from './http'
import { backoffDelay } from './backoff'

import type { MatchablePost } from './filter'

// Jetstream event shapes, per the official README
// (github.com/bluesky-social/jetstream)
type PostRecord = MatchablePost & {
  $type: string
  langs?: string[]
  createdAt?: string
}

type JetstreamEvent = {
  did: string
  time_us: number
  kind: 'commit' | 'identity' | 'account'
  account?: { active: boolean; status?: string }
  commit?: {
    rev: string
    operation: 'create' | 'update' | 'delete'
    collection: string
    rkey: string
    record?: PostRecord
    cid?: string
  }
}

// On reconnect, rewind cursor a few seconds for gapless playback
// (official Jetstream README recommendation). Values are microseconds.
const CURSOR_REWIND_US = 5_000_000
const CURSOR_SAVE_INTERVAL_MS = 10_000

// A dead link does not always produce a socket event. If the path disappears
// without the peer sending FIN or RST -- a switch reboot, a cable pulled, a NAT
// table wiped -- the connection sits half-open: no 'close', no 'error', and the
// reconnect below therefore never runs. The process stays perfectly healthy and
// ingests nothing. That is exactly what a 77-second link flap did on
// 2026-08-19: ingest stopped for 10.5 hours and only a reboot noticed.
//
// The stream carries every post on the network, several per second, so silence
// this long is never a quiet period -- it is a connection that has stopped
// existing. Anything above a few seconds would do; a minute is chosen to leave
// room for a slow replay without ever being mistaken for real traffic.
// Exported so scripts/probeWatchdog.ts derives its waits from the real value
// instead of a copy that can drift.
export const IDLE_TIMEOUT_MS = 60_000
const IDLE_CHECK_INTERVAL_MS = 10_000
// The independent second line, and the one that needs no timer to be right: a
// write on a half-open socket makes the kernel retransmit, and the retransmit
// eventually raises ECONNRESET or ETIMEDOUT, which DOES reach 'error'/'close'.
// A pong is deliberately not counted as liveness -- a peer that answers pings
// while sending no events is still a feed that has stopped.
const PING_INTERVAL_MS = 30_000
// ws has no connect timeout of its own, so a SYN into a black hole would hang
// in CONNECTING forever -- the same silent stall one step earlier.
const HANDSHAKE_TIMEOUT_MS = 30_000

// SkyFeed "remove by list" block: member DIDs are refreshed periodically
const LIST_REFRESH_INTERVAL_MS = 60 * 60 * 1000
// A list that has never been read is worse than a stale one: until it is,
// nobody is excluded. Those are asked for again this often, and the connection
// waits for them this long at startup and no longer.
const LIST_RETRY_INTERVAL_MS = 30_000
const LIST_STARTUP_WAIT_MS = 30_000

// The same event failing this many times is the event, not the database.
const MAX_ATTEMPTS_PER_EVENT = 3

// Old posts are garbage-collected. How much each feed keeps is per-feed
// config (retention: by age or by post count) — see filter.ts.

export class JetstreamSubscription {
  private ws?: WebSocket
  private cursor?: number
  // Wall clock, not event time: this measures whether the SOCKET is alive, and
  // a replay delivers hours-old events perfectly healthily.
  private lastMessageAt = 0
  // feed key -> DIDs muted for that feed by its moderation list.
  // Not private: the ingest path is the least covered code here and the most
  // consequential, so the tests drive it directly rather than through a socket.
  excludedDids = new Map<string, Set<string>>()
  // What was stored for a feed whose list had not been read yet, by author, so
  // that the list can be applied to it when it arrives.
  private unscreened = new Map<string, { uri: string; did: string }[]>()
  private attempts = 0
  // Failures per event, by its time. Kept for an event that was given up on,
  // too: the rewind on reconnect brings it back.
  private failures = new Map<number, number>()
  private stopped = false
  private timers: NodeJS.Timeout[] = []

  constructor(public db: Database, public service: string) {}

  async run(reconnectDelay: number) {
    // filters are loaded by FeedGenerator.create() before routing is built
    this.cursor = await this.loadCursor()
    let giveUp: NodeJS.Timeout | undefined
    await Promise.race([
      this.refreshExcludedDids(),
      new Promise((r) => (giveUp = setTimeout(r, LIST_STARTUP_WAIT_MS))),
    ])
    clearTimeout(giveUp)
    await this.gc()
    if (this.stopped) return
    this.connect(reconnectDelay)
    const every = (ms: number, f: () => void) => this.timers.push(setInterval(f, ms))
    every(CURSOR_SAVE_INTERVAL_MS, () => {
      this.saveCursor().catch((err) => console.error('jetstream: failed to save cursor', err))
    })
    every(LIST_REFRESH_INTERVAL_MS, () => this.refreshExcludedDids())
    every(LIST_RETRY_INTERVAL_MS, () => {
      if (this.listsMissing().length > 0) this.refreshExcludedDids()
    })
    every(GC_INTERVAL_MS, () => {
      this.gc().catch((err) => console.error('gc failed', err))
    })
    every(IDLE_CHECK_INTERVAL_MS, () => this.checkAlive())
    every(PING_INTERVAL_MS, () => {
      if (this.ws?.readyState === WebSocket.OPEN) this.ws.ping()
    })
  }

  // Ends the connection for good. The cursor is saved by the caller, which
  // also owns the database.
  stop() {
    this.stopped = true
    for (const t of this.timers) clearInterval(t)
    this.ws?.terminate()
  }

  // Public for the same reason as handleMessage below: the tests drive it with
  // a stub socket, because the failure it exists for cannot be reached through
  // a real connection. Returns whether it gave up on the current socket.
  checkAlive(now = Date.now()): boolean {
    const ws = this.ws
    if (!ws) return false
    const idleMs = now - this.lastMessageAt
    if (idleMs < IDLE_TIMEOUT_MS) return false
    console.warn(
      `jetstream: no data for ${Math.round(idleMs / 1000)}s, forcing a reconnect`,
    )
    // Stamped before terminating, not after: 'close' arrives asynchronously and
    // the next tick must not fire again while that reconnect is still landing.
    this.lastMessageAt = now
    // terminate(), not close(): a half-open socket will never answer a closing
    // handshake. This reaches 'close' below, which is the only reconnect path.
    ws.terminate()
    return true
  }

  private async gc() {
    await pruneFeeds(this.db)
  }

  private connect(reconnectDelay: number) {
    const params = new URLSearchParams()
    params.append('wantedCollections', 'app.bsky.feed.post')
    if (this.cursor) {
      params.append(
        'cursor',
        String(Math.max(0, this.cursor - CURSOR_REWIND_US)),
      )
    }
    const url = `${this.service}/subscribe?${params.toString()}`
    console.log(`jetstream: connecting to ${url}`)
    // Stamped before the socket exists, so the watchdog never counts the time
    // spent connecting: a slow handshake would otherwise terminate itself.
    this.lastMessageAt = Date.now()
    const ws = new WebSocket(url, { handshakeTimeout: HANDSHAKE_TIMEOUT_MS })
    this.ws = ws

    // One event at a time, in order: the cursor may only move past an event
    // that has been dealt with. After a failure the rest of this socket is
    // ignored — it will be replayed from the cursor by the next one.
    let queue = Promise.resolve()
    let abandoned = false
    ws.on('message', (data) => {
      this.lastMessageAt = Date.now()
      queue = queue.then(async () => {
        if (abandoned || this.ws !== ws) return
        try {
          await this.handleMessage(data.toString())
          this.attempts = 0
        } catch (err) {
          console.error('jetstream: could not handle message', err)
          abandoned = true
          ws.terminate()
        }
      })
    })
    ws.on('error', (err) => {
      console.error('jetstream: socket error', err)
    })
    ws.on('close', () => {
      // A socket we have already replaced can still close late; acting on it
      // would open a second connection alongside the live one.
      if (this.ws !== ws || this.stopped) return
      const delay = backoffDelay(reconnectDelay, this.attempts++)
      console.warn(`jetstream: disconnected, retrying in ${delay}ms`)
      setTimeout(() => {
        if (!this.stopped) this.connect(reconnectDelay)
      }, delay)
    })
  }

  // Public for the same reason as excludedDids above: testable end to end.
  async handleMessage(raw: string) {
    // Liveness is "bytes arrived", so it is stamped before anything can reject
    // this message -- an event for a collection we ignore still proves the
    // socket is carrying traffic.
    this.lastMessageAt = Date.now()
    let evt: JetstreamEvent
    try {
      evt = JSON.parse(raw) as JetstreamEvent
    } catch (err) {
      // Asking for it again would bring back the same bytes.
      console.error('jetstream: unreadable event skipped', err)
      return
    }
    try {
      await this.apply(evt)
    } catch (err) {
      // Left where it is, the cursor brings this event back after a reconnect.
      const count = (this.failures.get(evt.time_us) ?? 0) + 1
      if (this.failures.size > 1000) this.failures.clear()
      this.failures.set(evt.time_us, count)
      if (count < MAX_ATTEMPTS_PER_EVENT) throw err
      // It is the event only if the database takes other writes. A full disk
      // must not be answered by skipping every post until it has room.
      await this.saveCursor()
      console.error(`jetstream: giving up on the event at ${evt.time_us}`, err)
    }
    // Never back: the replay after a reconnect is older than the cursor, and
    // failing inside it would otherwise rewind a little further every time.
    this.cursor = Math.max(this.cursor ?? 0, evt.time_us)
  }

  private async apply(evt: JetstreamEvent) {
    // Gone for good, by its owner or by Bluesky. Deactivated and suspended
    // accounts come back, and the AppView hides their posts meanwhile.
    if (evt.kind === 'account') {
      const status = evt.account?.active === false ? evt.account.status : undefined
      if (status === 'deleted' || status === 'takendown') {
        // A range, not LIKE: this is what the index on uri can answer. '0' is
        // the character after '/'.
        await this.db
          .deleteFrom('post')
          .where('uri', '>=', `at://${evt.did}/`)
          .where('uri', '<', `at://${evt.did}0`)
          .execute()
      }
      return
    }
    if (evt.kind !== 'commit' || !evt.commit) return
    if (evt.commit.collection !== 'app.bsky.feed.post') return

    const uri = `at://${evt.did}/${evt.commit.collection}/${evt.commit.rkey}`

    if (evt.commit.operation === 'delete') {
      await this.db.deleteFrom('post').where('uri', '=', uri).execute()
      return
    }

    if (evt.commit.operation === 'create') {
      const record = evt.commit.record
      if (!record) return
      // A post can belong to several feeds; each feed applies its own
      // moderation list on top of the shared match.
      const feeds = matchingFeeds(record, evt.did).filter(
        (feed) => !this.excludedDids.get(feed)?.has(evt.did),
      )
      if (feeds.length === 0) return

      // Stamp with the relay-assigned event time, not the wall clock. This is
      // the same value the cursor is built from, so a replayed post lands in
      // its true position instead of on top of the feed. Deliberately NOT
      // record.createdAt, which the client sets and can therefore forge.
      const indexedAt = new Date(evt.time_us / 1000).toISOString()
      await this.db
        .insertInto('post')
        .values(
          feeds.map((feed) => ({
            uri,
            cid: evt.commit!.cid ?? '',
            indexedAt,
            feed,
          })),
        )
        .onConflict((oc) => oc.doNothing())
        .execute()
      const missing = this.listsMissing()
      if (missing.length > 0) {
        const lists = getExcludeListUris()
        for (const feed of feeds) {
          const list = lists.get(feed)
          if (!list || !missing.includes(list)) continue
          const held = this.unscreened.get(list) ?? []
          held.push({ uri, did: evt.did })
          this.unscreened.set(list, held)
        }
      }
    }
    // 'update' operations are not relevant for these feeds
  }

  // Cached per list URI so that several feeds sharing one list cost one fetch,
  // and so a failed refresh can fall back to the previous membership.
  private listCache = new Map<string, Set<string>>()

  // Lists in the config that have not been read once since the start.
  listsMissing(): string[] {
    return [...new Set(getExcludeListUris().values())].filter((uri) => !this.listCache.has(uri))
  }

  // Applies a list that has just been read for the first time to what was
  // stored without it. Only those rows: anything older was screened when it
  // arrived, and a change of membership is auto-purge's business.
  private async screen(listUri: string, dids: Set<string>) {
    const held = this.unscreened.get(listUri)
    if (!held) return
    this.unscreened.delete(listUri)
    const uris = held.filter((h) => dids.has(h.did)).map((h) => h.uri)
    if (uris.length === 0) return
    const feeds = [...getExcludeListUris()].filter(([, u]) => u === listUri).map(([f]) => f)
    for (let i = 0; i < uris.length; i += 200) {
      await this.db
        .deleteFrom('post')
        .where('feed', 'in', feeds)
        .where('uri', 'in', uris.slice(i, i + 200))
        .execute()
    }
    console.log(`exclude list ${listUri}: removed ${uris.length} post(s) stored before it was read`)
  }

  private refreshing = false

  // Never throws: a list that will not load is logged and asked for again.
  private async refreshExcludedDids() {
    if (this.refreshing) return
    this.refreshing = true
    try {
      await this.readLists()
    } finally {
      this.refreshing = false
    }
  }

  private async readLists() {
    const byFeed = getExcludeListUris()
    const next = new Map<string, Set<string>>()

    for (const uri of new Set(byFeed.values())) {
      try {
        const dids = await fetchListMembers(uri)
        this.listCache.set(uri, dids)
        await this.screen(uri, dids)
        console.log(`exclude list ${uri}: ${dids.size} accounts`)
      } catch (err) {
        // keep the previous membership on failure — better stale than empty
        console.error(`exclude list ${uri}: refresh failed`, err)
      }
    }

    for (const [feed, uri] of byFeed) {
      const dids = this.listCache.get(uri)
      if (dids) next.set(feed, dids)
    }
    this.excludedDids = next
  }

  private async loadCursor(): Promise<number | undefined> {
    const rows = await this.db.selectFrom('sub_state').selectAll().execute()
    const own = rows.find((r) => r.service === this.service)
    if (own) return own.cursor
    // A host we have not used before. A cursor is the time of an event and
    // means the same on every Jetstream host, so carry on from the newest one
    // rather than lose what was posted while the box was being switched over.
    const newest = Math.max(0, ...rows.map((r) => r.cursor))
    if (newest > 0) console.log(`jetstream: continuing from ${newest}, the newest cursor held`)
    return newest || undefined
  }

  async saveCursor() {
    const cursor = this.cursor
    if (!cursor) return
    // upsert: the starter kit's original updateCursor() only UPDATEs and
    // silently does nothing when the row is missing — we insert-or-update
    await this.db
      .insertInto('sub_state')
      .values({ service: this.service, cursor })
      .onConflict((oc) => oc.column('service').doUpdateSet({ cursor }))
      .execute()
  }
}
