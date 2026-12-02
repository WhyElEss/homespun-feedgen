import fs from 'node:fs'
import { WebSocketServer } from 'ws'
import { createDb, migrateToLatest } from '../src/db'
import { backoffDelay } from '../src/backoff'
import { JetstreamSubscription } from '../src/subscription'
import { loadFiltersOnce } from '../src/filter'

// Covers the ingest path: what a Jetstream event does to the database.
// This is the code that decides what ends up in every feed, and until now it
// was the only substantial file with no test at all.
//
// Run against a throwaway config and an in-memory database:
//   FEEDGEN_FILTERS_PATH=/tmp/sub-test-filters.json ts-node scripts/testSubscription.ts

const FIXTURE = process.env.FEEDGEN_FILTERS_PATH ?? '/tmp/sub-test-filters.json'

fs.writeFileSync(
  FIXTURE,
  JSON.stringify(
    {
      feeds: {
        coffee: {
          includePatterns: [{ pattern: 'coffee' }],
          excludePatterns: [{ pattern: 'decaf' }],
          retention: { type: 'hours', value: 72 },
          excludeListUri: 'at://did:plc:example/app.bsky.graph.list/fake',
        },
        // Overlaps deliberately: one post can land in two feeds.
        espresso: {
          includePatterns: [{ pattern: 'coffee|espresso' }],
          retention: { type: 'count', value: 500 },
        },
        // Author feed, so the DID gate is exercised too.
        onlyBob: {
          includeDids: ['did:plc:bob'],
          retention: { type: 'hours', value: 24 },
        },
      },
    },
    null,
    2,
  ),
)
process.env.FEEDGEN_FILTERS_PATH = FIXTURE

let pass = 0
let total = 0
const check = (name: string, cond: boolean, detail = '') => {
  total++
  if (cond) pass++
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  [${detail}]` : ''}`)
}

const US = 1_000 // microseconds per millisecond
const at = (iso: string) => Date.parse(iso) * US

const commit = (o: {
  did?: string
  rkey?: string
  op?: 'create' | 'update' | 'delete'
  text?: string
  time?: number
  collection?: string
  kind?: string
}) =>
  JSON.stringify({
    did: o.did ?? 'did:plc:alice',
    time_us: o.time ?? at('2026-08-02T12:00:00.000Z'),
    kind: o.kind ?? 'commit',
    commit: {
      rev: '1',
      operation: o.op ?? 'create',
      collection: o.collection ?? 'app.bsky.feed.post',
      rkey: o.rkey ?? 'aaa',
      cid: 'bafyexample',
      record: o.text === undefined ? undefined : { $type: 'app.bsky.feed.post', text: o.text },
    },
  })

const run = async () => {
  // loadFiltersOnce, not watchFilters: the watcher keeps an fs.watchFile
  // handle open and the process would never exit on success.
  loadFiltersOnce()
  const db = createDb(':memory:')
  await migrateToLatest(db)
  const sub = new JetstreamSubscription(db, 'wss://example.invalid')

  const rows = async (feed?: string) => {
    let q = db.selectFrom('post').selectAll()
    if (feed) q = q.where('feed', '=', feed)
    return q.execute()
  }

  console.log('\n── a matching post is stored')
  await sub.handleMessage(commit({ text: 'fresh coffee today', rkey: 'p1' }))
  const r1 = await rows()
  check('lands in both feeds whose patterns match', r1.length === 2, r1.map((r) => r.feed).sort().join(','))
  check('not in the author-only feed', !r1.some((r) => r.feed === 'onlyBob'))

  console.log('\n── indexedAt comes from time_us, not the wall clock')
  // The regression this guards: stamping with new Date() put replayed posts at
  // the top of the feed instead of their true position.
  const t = at('2026-07-04T08:30:00.000Z')
  await sub.handleMessage(commit({ text: 'coffee again', rkey: 'p2', time: t }))
  const r2 = (await rows()).find((r) => r.uri.endsWith('p2'))!
  check('stamped from the event', r2.indexedAt === '2026-07-04T08:30:00.000Z', r2.indexedAt)

  console.log('\n── an exclude applies per feed, not globally')
  // `coffee` excludes decaf; `espresso` has no exclude list, so it keeps the
  // post. Asserting on a total row count here would be wrong.
  await sub.handleMessage(commit({ text: 'decaf coffee', rkey: 'x1' }))
  check(
    'dropped by the feed that excludes it',
    !(await rows('coffee')).some((r) => r.uri.endsWith('x1')),
  )
  check(
    'kept by a feed that does not',
    (await rows('espresso')).some((r) => r.uri.endsWith('x1')),
  )

  console.log('\n── events that must store nothing at all')
  // Each case is measured against a freshly taken count, so one failure cannot
  // cascade into the rest.
  const stores = async (name: string, msg: string) => {
    const n = (await rows()).length
    await sub.handleMessage(msg)
    check(name, (await rows()).length === n)
  }
  await stores('no include match anywhere', commit({ text: 'tea only', rkey: 'x2' }))
  await stores(
    'another collection',
    commit({ text: 'coffee', rkey: 'x3', collection: 'app.bsky.feed.like' }),
  )
  await stores('a non-commit event', commit({ text: 'coffee', rkey: 'x4', kind: 'identity' }))
  await stores('a commit with no record', commit({ rkey: 'x5' }))
  await stores('a repeated create', commit({ text: 'fresh coffee today', rkey: 'p1' }))
  await stores('an update operation', commit({ text: 'coffee now', rkey: 'p1', op: 'update' }))

  console.log('\n── the author gate')
  await sub.handleMessage(commit({ did: 'did:plc:bob', text: 'anything at all', rkey: 'b1' }))
  check('a tracked author is stored with no pattern match', (await rows('onlyBob')).length === 1)
  await sub.handleMessage(commit({ did: 'did:plc:carol', text: 'anything at all', rkey: 'c1' }))
  check('an untracked author is not', (await rows('onlyBob')).length === 1)

  console.log('\n── the moderation list')
  sub.excludedDids = new Map([['coffee', new Set(['did:plc:mallory'])]])
  await sub.handleMessage(commit({ did: 'did:plc:mallory', text: 'coffee spam', rkey: 'm1' }))
  const m = await rows()
  check('blocked for the feed that lists them', !m.some((r) => r.feed === 'coffee' && r.uri.includes('mallory')))
  check('still stored for a feed that does not', m.some((r) => r.feed === 'espresso' && r.uri.includes('mallory')))

  console.log('\n── deletes')
  await sub.handleMessage(commit({ op: 'delete', rkey: 'p1' }))
  check('a delete removes the post from every feed', !(await rows()).some((r) => r.uri.endsWith('/p1')))
  const survived = (await rows()).length
  await sub.handleMessage(commit({ op: 'delete', rkey: 'never-existed' }))
  check('deleting an unknown post is harmless', (await rows()).length === survived)

  console.log('\n── the cursor')
  const late = at('2026-08-02T23:59:00.000Z')
  await sub.handleMessage(commit({ text: 'tea', rkey: 'z1', time: late }))
  check('advances even on an event that stores nothing', (sub as any).cursor === late)

  console.log('\n── the idle watchdog')
  // The regression this guards is a real outage: a 77-second link flap on
  // 2026-08-19 left the socket half-open, no 'close' or 'error' ever fired, and
  // ingest stopped for 10.5 hours behind a process that looked perfectly well.
  // Driven with a stub socket -- the whole point of the failure is that a real
  // connection produces no event to test against.
  const stub = { terminated: 0, readyState: 1, terminate() { this.terminated++ } }
  const sub2 = new JetstreamSubscription(db, 'wss://example.invalid')
  const poke = (o: Record<string, unknown>) => Object.assign(sub2 as any, o)

  poke({ ws: stub, lastMessageAt: Date.now() })
  check('a talking connection is left alone', sub2.checkAlive() === false && stub.terminated === 0)

  poke({ lastMessageAt: Date.now() - 61_000 })
  check('a silent one is terminated', sub2.checkAlive() === true && stub.terminated === 1)
  check(
    'and not terminated again while the reconnect lands',
    sub2.checkAlive() === false && stub.terminated === 1,
  )

  poke({ lastMessageAt: Date.now() - 61_000 })
  await sub2.handleMessage(commit({ text: 'tea', rkey: 'live1' }))
  check(
    'any arriving message counts, even one that stores nothing',
    sub2.checkAlive() === false && stub.terminated === 1,
  )

  poke({ lastMessageAt: Date.now() - 61_000 })
  await sub2.handleMessage('{ not json').catch(() => {})
  check(
    'so does one that cannot be parsed - bytes are bytes',
    sub2.checkAlive() === false && stub.terminated === 1,
  )

  poke({ ws: undefined, lastMessageAt: 0 })
  check('with no socket there is nothing to give up on', sub2.checkAlive() === false)

  console.log('\n── an account that is gone')
  {
    const acct = (did: string, account: object) =>
      JSON.stringify({ did, time_us: at('2026-08-03T00:00:00.000Z'), kind: 'account', account: { did, seq: 1, time: '', ...account } })
    const of = async (did: string) =>
      (await rows()).filter((r) => r.uri.startsWith(`at://${did}/`)).length
    for (const did of ['did:plc:gone', 'did:plc:goner', 'did:plc:taken', 'did:plc:away']) {
      await sub.handleMessage(commit({ did, text: 'coffee', rkey: 'q1' }))
      await sub.handleMessage(commit({ did, text: 'more coffee', rkey: 'q2' }))
    }
    const each = await of('did:plc:gone')
    await sub.handleMessage(acct('did:plc:gone', { active: false, status: 'deleted' }))
    check('a deleted account takes its posts with it', each === 4 && (await of('did:plc:gone')) === 0)
    check('...and nobody whose DID merely starts the same', (await of('did:plc:goner')) === each)
    await sub.handleMessage(acct('did:plc:taken', { active: false, status: 'takendown' }))
    check('so does one Bluesky took down', (await of('did:plc:taken')) === 0)
    await sub.handleMessage(acct('did:plc:away', { active: false, status: 'deactivated' }))
    check('a deactivated one may come back, and keeps them', (await of('did:plc:away')) === each)
    await sub.handleMessage(acct('did:plc:goner', { active: true }))
    check('an account that is merely announced is untouched', (await of('did:plc:goner')) === each)
  }

  console.log('\n── a write that fails')
  {
    const db3 = createDb(':memory:')
    await migrateToLatest(db3)
    const s = new JetstreamSubscription(db3, 'wss://example.invalid')
    const t1 = at('2026-08-02T10:00:00.000Z')
    const t2 = at('2026-08-02T10:00:01.000Z')
    await s.handleMessage(commit({ text: 'tea', rkey: 'w0', time: t1 }))
    const real = db3.insertInto.bind(db3)
    ;(db3 as any).insertInto = () => { throw new Error('disk I/O error') }
    let threw = false
    await s.handleMessage(commit({ text: 'coffee', rkey: 'w1', time: t2 })).catch(() => { threw = true })
    check('is reported', threw)
    check('...and does not move the cursor past the post', (s as any).cursor === t1)
    ;(db3 as any).insertInto = real
    await s.handleMessage(commit({ text: 'coffee', rkey: 'w1', time: t2 }))
    check('the replay stores it', (await db3.selectFrom('post').selectAll().execute()).length > 0 && (s as any).cursor === t2)
  }

  console.log('\n── reconnecting')
  {
    const d = Array.from({ length: 12 }, (_, i) => backoffDelay(3000, i, () => 0.5))
    check('the first retry is as quick as configured', d[0] === 3000, String(d[0]))
    check('later ones back off', d[1] === 6000 && d[2] === 12000, d.slice(0, 4).join())
    check('...to a minute and no further', Math.max(...d) === 60_000 && d[11] === 60_000)
    const spread = [backoffDelay(3000, 2, () => 0), backoffDelay(3000, 2, () => 0.999)]
    check('...with some spread, so two boxes do not knock together', spread[0] < 12000 && spread[1] > 12000, spread.join())
  }
  {
    // A socket that really drops, and a write that fails while it is up.
    const db4 = createDb(':memory:')
    await migrateToLatest(db4)
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    await new Promise((r) => wss.once('listening', r))
    const cursors: (string | null)[] = []
    const t1 = at('2026-08-02T11:00:00.000Z')
    const t2 = at('2026-08-02T11:00:01.000Z')
    // A real host replays what is after the cursor, rewind included.
    const events = [
      { text: 'tea', rkey: 'r0', time: t1 },
      { text: 'coffee', rkey: 'r1', time: t2 },
      { text: 'tea', rkey: 'r2', time: t2 + 1000 },
    ]
    wss.on('connection', (ws, req) => {
      cursors.push(new URL(req.url ?? '/', 'http://x').searchParams.get('cursor'))
      const from = Number(cursors[cursors.length - 1] ?? 0)
      for (const e of events) if (e.time > from) ws.send(commit(e))
    })
    const s = new JetstreamSubscription(db4, `ws://127.0.0.1:${(wss.address() as any).port}`)
    const real = db4.insertInto.bind(db4)
    let broken = 1
    ;(db4 as any).insertInto = (t: any) => {
      if (t === 'post' && broken-- > 0) throw new Error('disk I/O error')
      return real(t)
    }
    const warn = console.error
    console.error = () => {}
    ;(s as any).connect(5)
    const until = async (f: () => Promise<boolean> | boolean) => {
      for (let i = 0; i < 200; i++) {
        if (await f()) return true
        await new Promise((r) => setTimeout(r, 20))
      }
      return false
    }
    const stored = await until(async () =>
      (await db4.selectFrom('post').selectAll().execute()).some((r) => r.uri.endsWith('/r1')))
    console.error = warn
    check('a failed write makes it come back for the event', stored && cursors.length >= 2, cursors.join(' '))
    check('...asking from before it', Number(cursors[1]) > 0 && Number(cursors[1]) < t2, String(cursors[1]))
    check('...and then carries on', await until(() => (s as any).cursor === t2 + 1000))

    // One event that can never be stored must not hold the feed for ever.
    const before = cursors.length
    broken = Infinity
    console.error = () => {}
    // Two of them, closer together than the rewind, so that each reconnect
    // brings both back; the first gives-up must not be forgotten by the second.
    const poison = [5000, 6000].map((d, i) => ({ text: 'coffee', rkey: `poison${i}`, time: t2 + d }))
    events.push(...poison)
    for (const c of wss.clients) for (const e of poison) c.send(commit(e))
    const passed = await until(() => (s as any).cursor >= t2 + 6000)
    console.error = warn
    check('an event that fails every time is skipped in the end', passed, `${cursors.length - before} reconnects`)
    // But a database that takes nothing is not the event's fault.
    ;(db4 as any).insertInto = () => { throw new Error('disk full') }
    console.error = () => {}
    const held = (s as any).cursor
    const full = { text: 'coffee', rkey: 'full', time: t2 + 20_000_000 }
    events.push(full)
    for (const c of wss.clients) c.send(commit(full))
    await until(() => cursors.length > before + 12)
    check('a full disk does not make it skip posts', (s as any).cursor === held)
    ;(db4 as any).insertInto = real
    check('...and they are there once it has room', await until(async () =>
      (await db4.selectFrom('post').selectAll().execute()).some((r) => r.uri.endsWith('/full'))))
    console.error = warn
    s.stop()
    wss.close()
    for (const c of wss.clients) c.terminate()
  }

  console.log('\n── starting with no exclude list')
  {
    const db5 = createDb(':memory:')
    await migrateToLatest(db5)
    const LIST = 'at://did:plc:example/app.bsky.graph.list/fake'
    const s = new JetstreamSubscription(db5, 'wss://example.invalid')
    let answer: any = null
    const realFetch = global.fetch
    ;(global as any).fetch = async () => {
      if (!answer) throw new Error('network down')
      return { ok: true, status: 200, json: async () => answer }
    }
    const err = console.error
    console.error = () => {}
    await (s as any).refreshExcludedDids()
    console.error = err
    check('a list that has never loaded is known to be missing', s.listsMissing().join() === LIST, s.listsMissing().join())
    await s.handleMessage(commit({ did: 'did:plc:mallory', text: 'coffee spam', rkey: 'l1' }))
    await s.handleMessage(commit({ did: 'did:plc:alice', text: 'coffee', rkey: 'l2' }))
    answer = { items: [{ subject: { did: 'did:plc:mallory' } }] }
    await (s as any).refreshExcludedDids()
    const left = await db5.selectFrom('post').selectAll().execute()
    check('what got in meanwhile is taken out when it loads',
      !left.some((r) => r.feed === 'coffee' && r.uri.includes('mallory')))
    check('...from that feed only', left.some((r) => r.feed === 'espresso' && r.uri.includes('mallory')))
    check('...and only the listed accounts', left.some((r) => r.feed === 'coffee' && r.uri.includes('alice')))
    check('nothing is missing any more', s.listsMissing().length === 0)
    // Once a list has been read, membership changes are the sweep's business.
    answer = { items: [{ subject: { did: 'did:plc:alice' } }] }
    await (s as any).refreshExcludedDids()
    check('a later change of membership deletes nothing here',
      (await db5.selectFrom('post').selectAll().execute()).some((r) => r.feed === 'coffee' && r.uri.includes('alice')))
    global.fetch = realFetch
  }

  console.log('\n── moving to another Jetstream host')
  {
    const db6 = createDb(':memory:')
    await migrateToLatest(db6)
    await db6.insertInto('sub_state').values([
      { service: 'wss://old.example', cursor: 1_700_000_000_000_000 },
      { service: 'wss://older.example', cursor: 1_600_000_000_000_000 },
    ]).execute()
    const s = new JetstreamSubscription(db6, 'wss://new.example')
    check('the newest cursor is carried over', (await (s as any).loadCursor()) === 1_700_000_000_000_000)
    await db6.insertInto('sub_state').values({ service: 'wss://new.example', cursor: 5 }).execute()
    check('...unless the host has its own', (await (s as any).loadCursor()) === 5)
  }

  console.log(`\n${pass === total ? 'All' : `${pass} of`} ${total} checks passed`)
  process.exit(pass === total ? 0 : 1)
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
