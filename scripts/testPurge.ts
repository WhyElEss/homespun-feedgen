// Runs scripts/purgePosts.ts as a process against a throwaway database, with
// the AppView replaced by a stub. Usage: yarn test:purge
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'

let pass = 0
let total = 0
const check = (name: string, cond: boolean, detail = '') => {
  total++
  if (cond) pass++
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  [${detail.replace(/\n/g, ' | ')}]` : ''}`)
}

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bsky-feedgen-purge-'))
const DB = path.join(DIR, 'db.sqlite')
const FILTERS = path.join(DIR, 'filters.json')
const STUB = path.join(DIR, 'stub.js')
const uri = (did: string, n: number) => `at://${did}/app.bsky.feed.post/p${n}`

fs.writeFileSync(FILTERS, JSON.stringify({
  feeds: { f: { includePatterns: [{ pattern: 'vinyl' }], excludeListUri: 'at://did:plc:l/app.bsky.graph.list/x' } },
}))
fs.writeFileSync(STUB, `
globalThis.fetch = async (url) => {
  const u = new URL(url)
  const json = (b) => new Response(JSON.stringify(b), { status: 200 })
  if (u.pathname.endsWith('getPosts')) return json({ posts: u.searchParams.getAll('uris').map((uri) => ({
    uri, author: { did: uri.split('/')[2], handle: 'a.example' }, record: { text: 'no match here' } })) })
  if (u.pathname.endsWith('getList')) return json({ items: [{ subject: null }, { subject: { did: 'did:plc:bad' } }] })
  return new Response('{}', { status: 404 })
}
`)

const live = new Database(DB)
const reset = (rows: number) => {
  live.exec('drop table if exists post; create table post (uri text, cid text, indexedAt text, feed text, primary key (uri, feed))')
  const ins = live.prepare('insert into post values (?, ?, ?, ?)')
  for (let i = 0; i < rows; i++) ins.run(uri(i === 0 ? 'did:plc:bad' : 'did:plc:ok', i), 'c', '2026-01-01T00:00:00.000Z', 'f')
  for (const f of fs.readdirSync(DIR)) if (/^(purged|db-backup)/.test(f)) fs.rmSync(path.join(DIR, f))
}
const purge = (...args: string[]) => {
  const r = spawnSync(process.execPath, ['-r', STUB, '-r', 'ts-node/register', path.join(__dirname, 'purgePosts.ts'), ...args], {
    encoding: 'utf8',
    env: { ...process.env, FEEDGEN_SQLITE_LOCATION: DB, FEEDGEN_FILTERS_PATH: FILTERS },
  })
  const line = r.stdout.split('\n').filter((l) => l.startsWith('{')).pop()
  return { ...r, json: line ? JSON.parse(line) : null }
}
const count = () => (live.prepare('select count(*) n from post').get() as any).n
const files = (re: RegExp) => fs.readdirSync(DIR).filter((f) => re.test(f)).sort()

console.log('\n── the cap is judged on the delete itself')
reset(4)
let r = purge('--rejected', '--json', '--apply', '--max', '3')
check('a sweep over --max deletes nothing', count() === 4 && r.json?.refused === true && r.json?.applied === false, r.stdout + r.stderr)
check('...and leaves no dump saying it did', files(/^purged/).length === 0, files(/^purged/).join())
check('...and still says how many it found', r.json?.count === 4)
r = purge('--rejected', '--json', '--apply', '--max', '4')
check('one at the cap goes ahead', count() === 0 && r.json?.applied === true, r.stdout + r.stderr)
reset(4)
r = purge('--rejected', '--json', '--apply', '--max', 'lots')
check('a --max that is not a number is refused', count() === 4 && r.status !== 0, r.stdout)

console.log('\n── the copy taken first')
// Rows that are still in the write-ahead log are in the database but not in
// the file, which is exactly what copying the file misses.
reset(0)
live.pragma('journal_mode = WAL')
live.pragma('wal_autocheckpoint = 0')
reset(3)
r = purge('--rejected', '--json', '--apply')
const [copy] = files(/^db-backup-purge-.*\.sqlite$/)
let inCopy = -1
try {
  inCopy = (new Database(path.join(DIR, copy), { readonly: true }).prepare('select count(*) n from post').get() as any).n
} catch (err) { inCopy = -1 }
check('it holds every row as it was', inCopy === 3, `${inCopy} of 3 ${r.stderr}`)
live.pragma('journal_mode = DELETE')

reset(2)
const taken: string[] = []
for (let i = 0; i < 12; i++) {
  const stamp = new Date(Date.now() + i * 1000).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  taken.push(path.join(DIR, `purged-${stamp}.json`), path.join(DIR, `db-backup-purge-${stamp}.sqlite`))
}
taken.forEach((f) => fs.writeFileSync(f, 'someone else'))
r = purge('--rejected', '--json', '--apply')
check('a sweep in the same second overwrites nobody',
  taken.every((f) => fs.readFileSync(f, 'utf8') === 'someone else'))
check('...and still leaves its own dump', r.json?.applied === true && fs.existsSync(r.json.dump) && count() === 0, r.stdout + r.stderr)
check('...with a name the Activity tab reads', /purged-\d{8}T\d{6}Z\.json$/.test(r.json?.dump ?? ''), r.json?.dump)

console.log('\n── the blocklist sweep')
reset(3)
r = purge('--blocked', '--json', '--apply')
check('takes the listed account and nobody else', count() === 2 && r.json?.count === 1, r.stdout + r.stderr)

live.close()
fs.rmSync(DIR, { recursive: true, force: true })
console.log(`\n${pass === total ? 'All' : `${pass} of`} ${total} checks passed`)
process.exit(pass === total ? 0 : 1)
