// Runs the whole service as a child process and talks to it over HTTP: what it
// serves, what it refuses, how it starts and how it stops. Usage: yarn test:service
//
// Every other suite drives one module. What is covered here only exists once
// the pieces are put together. No network: the firehose points at a closed port.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, ChildProcess } from 'node:child_process'
import { createDb, migrateToLatest } from '../src/db'

let pass = 0
let total = 0
const check = (name: string, cond: boolean, detail = '') => {
  total++
  if (cond) pass++
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  [${detail}]` : ''}`)
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bsky-feedgen-service-'))
const DB = path.join(TMP, 'db.sqlite')
const FILTERS = path.join(TMP, 'filters.json')
const PORT = 34567
const DID = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa'
const FEED = (rkey: string) => `at://${DID}/app.bsky.feed.generator/${rkey}`

const start = (env: Record<string, string> = {}) => {
  const child = spawn(
    process.execPath,
    ['-r', require.resolve('ts-node/register/transpile-only'), path.join(__dirname, '..', 'src', 'index.ts')],
    {
      cwd: TMP, // no .env here
      env: {
        PATH: process.env.PATH ?? '',
        TS_NODE_PROJECT: path.join(__dirname, '..', 'tsconfig.json'),
        FEEDGEN_PORT: String(PORT),
        FEEDGEN_LISTENHOST: '127.0.0.1',
        FEEDGEN_SQLITE_LOCATION: DB,
        FEEDGEN_FILTERS_PATH: FILTERS,
        FEEDGEN_DATA_DIR: TMP,
        FEEDGEN_HOSTNAME: 'feed.example.com',
        FEEDGEN_PUBLISHER_DID: DID,
        FEEDGEN_SERVICE_DID: DID,
        FEEDGEN_SUBSCRIPTION_ENDPOINT: 'ws://127.0.0.1:9',
        ...env,
      },
    },
  )
  let log = ''
  child.stdout.on('data', (d) => (log += d))
  child.stderr.on('data', (d) => (log += d))
  const exited = new Promise<number | null>((r) => child.once('exit', (code, sig) => r(sig ? -1 : code)))
  return { child, exited, log: () => log }
}

const within = <T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> =>
  Promise.race([p, new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), ms).unref())])

const get = async (method: string, params: Record<string, string> = {}) => {
  const r = await fetch(`http://127.0.0.1:${PORT}/xrpc/${method}?${new URLSearchParams(params)}`)
  return { status: r.status, body: (await r.json()) as any }
}

const up = async (child: ChildProcess) => {
  for (let i = 0; i < 300 && child.exitCode === null; i++) {
    try {
      return (await get('app.bsky.feed.describeFeedGenerator')).status === 200
    } catch {
      await new Promise((r) => setTimeout(r, 100))
    }
  }
  return false
}

const run = async () => {
  fs.writeFileSync(
    FILTERS,
    JSON.stringify({
      feeds: {
        coffee: {
          includePatterns: [{ pattern: 'coffee' }],
          retention: { type: 'count', value: 500 },
          // Never answered, as there is no network: starting must not wait on it.
          excludeListUri: 'at://did:plc:example/app.bsky.graph.list/fake',
        },
      },
    }),
  )
  const db = createDb(DB)
  await migrateToLatest(db)
  const at = (s: number) => new Date(Date.UTC(2026, 10, 1, 0, 0, s)).toISOString()
  await db
    .insertInto('post')
    .values([
      ...[1, 2, 3].map((i) => ({ uri: `at://did:plc:x/app.bsky.feed.post/old${i}`, cid: `cid${i}`, indexedAt: at(i), feed: 'coffee' })),
      // Five posts in one millisecond, which a page boundary falls inside.
      ...[1, 2, 3, 4, 5].map((i) => ({ uri: `at://did:plc:x/app.bsky.feed.post/same${i}`, cid: `cidsame${i}`, indexedAt: at(30), feed: 'coffee' })),
    ])
    .execute()
  await db.insertInto('sub_state').values({ service: 'ws://127.0.0.1:9', cursor: 1_700_000_000_000_000 }).execute()
  await db.destroy()

  console.log('\n── starting')
  const s = start()
  const answers = await up(s.child)
  check('it answers', answers, answers ? '' : s.log().slice(-300))

  console.log('\n── serving')
  const describe = await get('app.bsky.feed.describeFeedGenerator')
  check('it lists its feeds', describe.body.feeds?.[0]?.uri === FEED('coffee'))
  const skeleton = (params: Record<string, string>) =>
    get('app.bsky.feed.getFeedSkeleton', { feed: FEED('coffee'), ...params })
  const all = await skeleton({})
  check('a feed comes back newest first',
    all.body.feed?.length === 8 && all.body.feed[7].post.endsWith('/old1'), JSON.stringify(all.body).slice(0, 120))

  const seen: string[] = []
  let cursor: string | undefined
  for (let i = 0; i < 10; i++) {
    const page = await skeleton({ limit: '2', ...(cursor ? { cursor } : {}) })
    if (!page.body.feed?.length) break
    seen.push(...page.body.feed.map((f: any) => f.post))
    cursor = page.body.cursor
  }
  check('paging skips nothing, even inside one millisecond', seen.length === 8 && new Set(seen).size === 8, `${seen.length} posts`)

  const old = await skeleton({ cursor: String(Date.parse(at(3))) })
  check('a cursor handed out before this still works', old.body.feed?.length === 2, JSON.stringify(old.body).slice(0, 80))

  for (const bad of ['garbage', '99999999999999999999', '-5', '1e3', '12::', '::abc']) {
    const r = await skeleton({ cursor: bad })
    check(`cursor "${bad}" is the caller's mistake, not ours`, r.status === 400, String(r.status))
  }
  for (const rkey of ['nosuchfeed', 'constructor', 'toString', '__proto__']) {
    const r = await get('app.bsky.feed.getFeedSkeleton', { feed: FEED(rkey) })
    check(`feed "${rkey}" is unknown`, r.status === 400 && r.body.error === 'UnsupportedAlgorithm', `${r.status} ${r.body.error}`)
  }

  console.log('\n── stopping')
  const t0 = Date.now()
  s.child.kill('SIGTERM')
  const code = await within(s.exited, 8000)
  check('SIGTERM ends it cleanly', code === 0, `${code} after ${Date.now() - t0}ms`)
  s.child.kill('SIGKILL')

  console.log('\n── refusing to start')
  fs.writeFileSync(FILTERS, '{ broken')
  const b = start()
  const bcode = await within(b.exited, 30_000)
  check('a broken config is an exit, with the reason in the log', bcode === 1 && /JSON/.test(b.log()), `${bcode}`)
  b.child.kill('SIGKILL')

  fs.rmSync(TMP, { recursive: true, force: true })
  console.log(`\n${pass === total ? 'All' : `${pass} of`} ${total} checks passed`)
  process.exit(pass === total ? 0 : 1)
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
