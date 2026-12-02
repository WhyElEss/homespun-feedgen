// Covers the one place every outgoing request goes through, and checks that it
// IS the one place. Usage: yarn test:http
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { request, fetchListMembers } from '../src/http'

let pass = 0
let total = 0
const check = (name: string, cond: boolean, detail = '') => {
  total++
  if (cond) pass++
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  [${detail}]` : ''}`)
}

const LIST = 'at://did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/app.bsky.graph.list/xyz'

const run = async () => {
  let pages: (cursor: string | null) => any = () => ({ items: [] })
  let calls = 0
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    if (url.pathname === '/silent') return // accepts the request and never answers
    if (url.pathname === '/drip') {
      // Headers at once, then a body that never ends: a timeout that only
      // covered the headers would hang here.
      res.writeHead(200)
      const t = setInterval(() => res.write('.'), 20)
      res.on('close', () => clearInterval(t))
      return
    }
    if (url.pathname === '/xrpc/app.bsky.graph.getList') {
      calls++
      const body = pages(url.searchParams.get('cursor'))
      res.writeHead(body === null ? 502 : 200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify(body ?? {}))
    }
    res.end('ok')
  })
  server.listen(0, '127.0.0.1')
  await new Promise((r) => server.once('listening', r))
  const base = `http://127.0.0.1:${(server.address() as any).port}`
  const failure = async (p: Promise<unknown>): Promise<string | null> => {
    try { await p; return null } catch (err: any) { return String(err?.message ?? err) }
  }

  console.log('\n── a request cannot hang')
  check('an answer comes through', (await (await request(`${base}/`, {}, 1000)).text()) === 'ok')
  const t0 = Date.now()
  const silent = await failure(request(`${base}/silent`, {}, 150))
  check('a server that never answers is given up on', silent !== null && Date.now() - t0 < 2000, String(silent))
  const drip = await failure(request(`${base}/drip`, {}, 150).then((r) => r.text()))
  check('...and so is one whose body never ends', drip !== null, String(drip))

  console.log('\n── reading a moderation list')
  pages = (c) =>
    c === null
      ? { items: [{ subject: { did: 'did:plc:a' } }, { subject: null }], cursor: '2' }
      : { items: [{ subject: { did: 'did:plc:b' } }] }
  const members = await fetchListMembers(LIST, { api: base })
  check('every page is read', [...members].join() === 'did:plc:a,did:plc:b', [...members].join())

  calls = 0
  pages = () => ({ items: [], cursor: 'same' })
  const loop = await failure(fetchListMembers(LIST, { api: base }))
  check('a cursor that repeats ends in an error, not a loop', loop !== null && calls < 5, `${calls} calls`)

  calls = 0
  pages = () => ({ items: [], cursor: String(calls) })
  const endless = await failure(fetchListMembers(LIST, { api: base, maxPages: 10 }))
  check('...and so does one that never ends', endless !== null && calls === 10, `${calls} calls`)

  // A list cut short would let everyone on the missing pages back in.
  pages = (c) => (c === null ? { items: [{ subject: { did: 'did:plc:a' } }], cursor: '2' } : null)
  check('a page that fails fails the whole list', (await failure(fetchListMembers(LIST, { api: base }))) !== null)

  console.log('\n── nothing goes around it')
  const root = path.join(__dirname, '..')
  const offenders: string[] = []
  for (const dir of ['src', 'scripts']) {
    for (const f of fs.readdirSync(path.join(root, dir))) {
      if (!f.endsWith('.ts') || f.startsWith('test') || f === 'adminPage.ts' || f === 'previewAdminPage.ts') continue
      if (dir === 'src' && f === 'http.ts') continue
      const src = fs.readFileSync(path.join(root, dir, f), 'utf8')
      src.split('\n').forEach((line, i) => {
        if (/\bfetch\(/.test(line.replace(/\/\/.*/, ''))) offenders.push(`${dir}/${f}:${i + 1}`)
      })
    }
  }
  check('no file calls fetch() by itself', offenders.length === 0, offenders.join(' '))

  server.closeAllConnections()
  server.close()
  console.log(`\n${pass === total ? 'All' : `${pass} of`} ${total} checks passed`)
  process.exit(pass === total ? 0 : 1)
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
