// Runs scripts/whyNot.ts as a process against a throwaway database, with the
// AppView replaced by a stub. Usage: yarn test:whynot
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createDb, migrateToLatest } from '../src/db'

let pass = 0
let total = 0
const check = (name: string, cond: boolean, detail = '') => {
  total++
  if (cond) pass++
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  [${detail.replace(/\n/g, ' | ')}]` : ''}`)
}

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bsky-feedgen-whynot-'))
const DB = path.join(DIR, 'elsewhere.sqlite')
const FILTERS = path.join(DIR, 'filters.json')
const STUB = path.join(DIR, 'stub.js')
const post = (k: string) => `at://did:plc:ok/app.bsky.feed.post/${k}`
const LABELER = 'did:plc:ar7c4by46qjdydhdevvrndac'

fs.writeFileSync(FILTERS, JSON.stringify({
  feeds: {
    f: { displayName: 'Records', includePatterns: [{ pattern: 'vinyl' }], moderationLabels: ['porn'] },
    g: { includePatterns: [{ pattern: 'nothing' }] },
  },
}))
fs.writeFileSync(STUB, `
globalThis.fetch = async (url) => {
  const u = new URL(String(url))
  const uri = u.searchParams.get('uris') || ''
  if (uri.endsWith('down')) return new Response('{}', { status: 500 })
  if (uri.endsWith('gone')) return new Response('{"posts":[]}', { status: 200 })
  return new Response(JSON.stringify({ posts: [{
    uri, author: { did: 'did:plc:ok', handle: 'a.example' }, record: { text: 'my vinyl' },
    labels: [{ src: '${LABELER}', uri, val: 'porn' }],
  }] }), { status: 200 })
}
`)

const run = async () => {
  const db = createDb(DB)
  await migrateToLatest(db)
  await db.insertInto('post').values({
    uri: post('here'), cid: 'c', feed: 'f', indexedAt: '2026-01-01T00:00:00.000Z',
  } as any).execute()
  await db.destroy()

  const whyNot = (args: string[], env: Record<string, string> = {}) => {
    const r = spawnSync(process.execPath, ['-r', STUB, '-r', 'ts-node/register', path.join(__dirname, 'whyNot.ts'), ...args], {
      encoding: 'utf8',
      env: { ...process.env, FEEDGEN_SQLITE_LOCATION: DB, FEEDGEN_FILTERS_PATH: FILTERS, ...env },
    })
    return { out: r.stdout + r.stderr, code: r.status }
  }

  let r = whyNot([post('here')])
  check('the configured database is the one asked', /in DB:\s+YES/.test(r.out), r.out)
  check('a match is explained', /matched "vinyl"/.test(r.out))
  check('a label that hides the post is named', /hidden.*porn/i.test(r.out), r.out)

  r = whyNot([post('down'), post('here')])
  check('a server error is not "post not found"', /HTTP 500/.test(r.out) && !/not found/.test(r.out), r.out)
  check('...and the next post is still answered', /in DB:\s+YES/.test(r.out))
  check('...and the exit code says something failed', r.code !== 0, String(r.code))
  r = whyNot([post('gone')])
  check('a post that is gone says so', /deleted/.test(r.out), r.out)
  r = whyNot(['--feed', 'g', post('here')])
  check('--feed narrows it to one', /--- g/.test(r.out) && !/--- f/.test(r.out), r.out)
  r = whyNot([post('here')], { FEEDGEN_SQLITE_LOCATION: path.join(DIR, 'nope.sqlite') })
  check('a database that is not there is an error, not an empty one',
    r.code !== 0 && !fs.existsSync(path.join(DIR, 'nope.sqlite')), r.out)

  fs.rmSync(DIR, { recursive: true, force: true })
  console.log(`\n${pass === total ? 'All' : `${pass} of`} ${total} checks passed`)
  process.exit(pass === total ? 0 : 1)
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
