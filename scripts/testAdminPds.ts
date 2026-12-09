// Covers the writes to a feed RECORD on the PDS, against a PDS that can be told
// to misbehave. Usage: yarn test:adminpds
//
// Everything here is about what a bad answer from the PDS must NOT lead to: a
// live feed overwritten, an avatar lost, a write reported as failed that went
// through. No real PDS is contacted.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { AtpAgent } from '@atproto/api'
import express from 'express'
import { createAdminRouter } from '../src/admin'
import { createFeedRecord, login, updateFeedRecord, PDS_TIMEOUT, PUT_RETRY } from '../src/adminPds'

let pass = 0
let total = 0
const check = (name: string, cond: boolean, detail = '') => {
  total++
  if (cond) pass++
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  [${detail}]` : ''}`)
}

const DID = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa'
const SERVICE = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb'
const BLOB = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
const CID = 'bafyreid27zk7lbis4zw5fz4podbvbs4fc5ivwji3dmrwa6zggnj4bnd57u'
const CID2 = 'bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm'
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])

type Canned = { status: number; body: any }
const state: {
  record: { cid: string; value: any } | null
  get?: Canned
  blob: { status: number; body?: any; bytes?: Buffer }
  put: ((body: any) => Canned)[]
  puts: any[]
  uploads: number
  silent?: boolean
} = { record: null, blob: { status: 200, bytes: PNG }, put: [], puts: [], uploads: 0 }

const store = (body: any, cid = CID2): Canned => {
  state.record = { cid, value: body.record }
  return { status: 200, body: { uri: `at://${DID}/app.bsky.feed.generator/${body.rkey}`, cid } }
}
const boom: Canned = { status: 500, body: { error: 'InternalServerError', message: 'boom' } }
const invalidSwap: Canned = { status: 400, body: { error: 'InvalidSwap', message: 'Record was at …' } }

const pds = http.createServer((req, res) => {
  const chunks: Buffer[] = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    if (state.silent) return
    const name = (req.url ?? '').split('?')[0].replace('/xrpc/', '')
    const json = (c: Canned) => {
      res.writeHead(c.status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(c.body))
    }
    if (name === 'com.atproto.repo.getRecord') {
      if (state.get) return json(state.get)
      if (!state.record) {
        return json({ status: 400, body: { error: 'RecordNotFound', message: 'Could not locate record' } })
      }
      return json({
        status: 200,
        body: { uri: `at://${DID}/app.bsky.feed.generator/x`, cid: state.record.cid, value: state.record.value },
      })
    }
    if (name === 'com.atproto.repo.putRecord') {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      state.puts.push(body)
      return json((state.put.shift() ?? store)(body))
    }
    if (name === 'com.atproto.server.createSession') {
      return json({ status: 200, body: { did: DID, handle: 'a.example', accessJwt: 'x', refreshJwt: 'y' } })
    }
    if (name === 'com.atproto.repo.uploadBlob') {
      state.uploads++
      return json({
        status: 200,
        body: { blob: { $type: 'blob', ref: { $link: BLOB }, mimeType: 'image/png', size: PNG.length } },
      })
    }
    if (name === 'com.atproto.sync.getBlob') {
      if (state.blob.bytes && state.blob.status === 200) {
        res.writeHead(200, { 'content-type': 'image/png' })
        return res.end(state.blob.bytes)
      }
      return json({ status: state.blob.status, body: state.blob.body ?? {} })
    }
    json({ status: 404, body: { error: 'NotFound', message: name } })
  })
})

const live = (extra: any = {}) => ({
  $type: 'app.bsky.feed.generator',
  did: SERVICE,
  displayName: 'Old name',
  createdAt: '2026-01-01T00:00:00.000Z',
  ...extra,
})
const withAvatar = () =>
  live({ avatar: { $type: 'blob', ref: { $link: BLOB }, mimeType: 'image/png', size: 12 } })

const failure = async (p: Promise<unknown>): Promise<string | null> => {
  try {
    await p
    return null
  } catch (err: any) {
    return String(err?.message ?? err)
  }
}

const run = async () => {
  pds.listen(0, '127.0.0.1')
  await new Promise((r) => pds.once('listening', r))
  const url = `http://127.0.0.1:${(pds.address() as any).port}`
  process.env.PDS_URL = url
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'bsky-feedgen-pds-'))
  process.env.FEEDGEN_DATA_DIR = DATA
  PUT_RETRY.baseMs = 1
  const agent = new AtpAgent({ service: url })
  const backups = () => fs.readdirSync(DATA).filter((f) => f.startsWith('record-backup-'))
  const reset = (record: typeof state.record) => {
    Object.assign(state, {
      record, get: undefined, blob: { status: 200, bytes: PNG }, put: [], puts: [], uploads: 0, silent: false,
    })
    for (const f of fs.readdirSync(DATA)) fs.rmSync(path.join(DATA, f), { recursive: true })
  }

  console.log('\n── creating a feed')
  reset(null)
  await createFeedRecord(agent, DID, SERVICE, 'fresh', { displayName: 'Fresh' })
  check('a new record is written', state.puts.length === 1)
  check('...with a swap that demands nothing is there', state.puts[0].swapRecord === null,
    JSON.stringify(state.puts[0].swapRecord))

  reset({ cid: CID, value: live() })
  const taken = await failure(createFeedRecord(agent, DID, SERVICE, 'taken', { displayName: 'X' }))
  check('an existing record is refused', String(taken).includes('already exists'))
  check('...with nothing written', state.puts.length === 0)

  reset({ cid: CID, value: live() })
  state.get = boom
  const blind = await failure(createFeedRecord(agent, DID, SERVICE, 'taken', { displayName: 'X' }))
  check('a PDS that cannot answer is not taken for "nothing there"',
    blind !== null && state.puts.length === 0, `${blind}; ${state.puts.length} writes`)

  console.log('\n── replacing an avatar')
  reset({ cid: CID, value: withAvatar() })
  state.blob = { status: 503 }
  const lost = await failure(updateFeedRecord(agent, DID, 'x', { avatar: PNG }))
  check('an outgoing avatar that cannot be saved stops the write',
    lost !== null && state.puts.length === 0, String(lost))
  check('...before anything is uploaded', state.uploads === 0)

  reset({ cid: CID, value: withAvatar() })
  state.blob = { status: 400, body: { error: 'BlobNotFound', message: 'Blob not found' } }
  check('one the PDS says is already gone does not',
    (await failure(updateFeedRecord(agent, DID, 'x', { avatar: PNG }))) === null && state.puts.length === 1)

  reset({ cid: CID, value: withAvatar() })
  fs.writeFileSync(path.join(DATA, 'blocker'), '')
  process.env.FEEDGEN_DATA_DIR = path.join(DATA, 'blocker')
  const nowhere = await failure(updateFeedRecord(agent, DID, 'x', { avatar: PNG }))
  process.env.FEEDGEN_DATA_DIR = DATA
  check('a copy that cannot be written to disk stops it too',
    nowhere !== null && state.puts.length === 0, String(nowhere))

  reset({ cid: CID, value: withAvatar() })
  const ok = await updateFeedRecord(agent, DID, 'x', { avatar: PNG })
  check('a good one is written', state.puts.length === 1 && ok.changed.join() === 'avatar')
  check('...with the old bytes kept', !!ok.backup && fs.existsSync(path.join(ok.backup, 'x.avatar.bin')))

  console.log('\n── nothing to change')
  reset({ cid: CID, value: live() })
  check('is refused', (await failure(updateFeedRecord(agent, DID, 'x', { displayName: 'Old name' }))) === 'nothing to change')
  check('...and leaves no backup folder behind', backups().length === 0, backups().join())
  check('a bad image is refused before a backup is made',
    (await failure(updateFeedRecord(agent, DID, 'x', { avatar: Buffer.from('not an image') }))) !== null &&
      backups().length === 0)

  console.log('\n── a write whose answer was lost')
  reset({ cid: CID, value: live() })
  state.put = [(b) => { store(b); return boom }, () => invalidSwap]
  const landed = await updateFeedRecord(agent, DID, 'x', { displayName: 'New name' })
    .catch((e) => ({ cid: String(e?.message ?? e) }))
  check('a 500 after the record landed is reported as written', landed.cid === CID2, landed.cid)

  reset({ cid: CID, value: live() })
  state.put = [
    () => { state.record = { cid: CID2, value: live({ displayName: 'Someone else' }) }; return boom },
    () => invalidSwap,
  ]
  const clash = await failure(updateFeedRecord(agent, DID, 'x', { displayName: 'New name' }))
  check('somebody else\'s edit in between is still a conflict', clash !== null, String(clash))

  reset({ cid: CID, value: live() })
  state.put = [() => boom, store]
  check('a 500 that did not land is retried',
    (await updateFeedRecord(agent, DID, 'x', { displayName: 'New name' })).cid === CID2 && state.puts.length === 2)

  reset(null)
  state.put = [(b) => { store(b); return boom }, () => invalidSwap]
  check('the same holds for a new record',
    (await failure(createFeedRecord(agent, DID, SERVICE, 'fresh', { displayName: 'Fresh' }))) === null)

  console.log('\n── the wizard, with the config edited while it talks to the PDS')
  {
    reset(null)
    const FILTERS = path.join(DATA, 'filters.json')
    process.env.FEEDGEN_FILTERS_PATH = FILTERS
    const feed = (pattern: string) => ({ includePatterns: [{ pattern }] })
    const write = (c: any) => fs.writeFileSync(FILTERS, JSON.stringify(c))
    write({ feeds: { coffee: feed('coffee') } })
    const app = express()
    app.use('/admin', createAdminRouter({
      writable: true,
      identity: { publisherDid: DID, serviceDid: SERVICE, hostname: 'feed.example.com', subscriptionEndpoint: 'wss://x' },
    }))
    const server = app.listen(0, '127.0.0.1')
    await new Promise((r) => server.once('listening', r))
    const admin = `http://127.0.0.1:${(server.address() as any).port}/admin`
    const digest = ((await (await fetch(`${admin}/filters`)).json()) as any).digest
    state.put = [(b) => { write({ feeds: { coffee: feed('coffee|espresso') } }); return store(b) }]
    const r = await fetch(`${admin}/feeds`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        handle: 'a.example', password: 'x', rkey: 'tea', displayName: 'Tea',
        feed: feed('tea'), expectedDigest: digest,
      }),
    })
    const body = (await r.json()) as any
    const onDisk = JSON.parse(fs.readFileSync(FILTERS, 'utf8'))
    check('the new feed is added', r.status === 200 && !!onDisk.feeds.tea, JSON.stringify(body))
    check('...and the edit made meanwhile is kept',
      onDisk.feeds.coffee.includePatterns[0].pattern === 'coffee|espresso')
    check('...and the page is not told it has seen that edit', body.digest === null, String(body.digest))
    server.close()
  }

  console.log('\n── a PDS that goes quiet')
  reset({ cid: CID, value: live() })
  state.silent = true
  PDS_TIMEOUT.ms = 200
  const t0 = Date.now()
  const quiet = await failure(login('a.example', 'x'))
  check('is given up on', quiet !== null && Date.now() - t0 < 5000, `${quiet} ${Date.now() - t0} ms`)
  PDS_TIMEOUT.ms = 60_000

  console.log('\n── the copy made before a write')
  reset({ cid: CID, value: live() })
  const edited = await updateFeedRecord(agent, DID, 'x', { displayName: 'New name' })
  check('holds the record as it WAS',
    JSON.parse(fs.readFileSync(path.join(edited.backup!, 'x.json'), 'utf8')).value.displayName === 'Old name')

  // The command-line scripts, as processes, answering their prompts.
  const env = (extra: any = {}) => ({
    ...process.env, PDS_URL: url, FEEDGEN_DATA_DIR: DATA, FEEDGEN_PUBLISHER_DID: DID, FEEDGEN_SERVICE_DID: SERVICE,
    DOTENV_CONFIG_PATH: '/nonexistent', ...extra,
  })
  const script = (file: string, args: string[], answers: [string, string][]) =>
    new Promise<{ out: string; code: number | null }>((resolve) => {
      const p = spawn(process.execPath, ['-r', 'ts-node/register', path.join(__dirname, file), ...args], { env: env() })
      let out = ''
      let from = 0
      const todo = [...answers]
      const onData = (d: Buffer) => {
        out += d
        while (todo.length) {
          const at = out.indexOf(todo[0][0], from)
          if (at === -1) return
          from = at + todo[0][0].length
          p.stdin.write(todo.shift()![1] + '\n')
        }
      }
      p.stdout.on('data', onData)
      p.stderr.on('data', onData)
      const t = setTimeout(() => p.kill(), 60000)
      p.on('exit', (code) => { clearTimeout(t); resolve({ out, code }) })
    })
  const SIGNIN: [string, string][] = [['handle', 'a.example'], ['password', 'hunter2hunter2']]
  const pair = () => ({
    record: JSON.parse(fs.readFileSync(path.join(DATA, 'feed-record-backup-x.json'), 'utf8')),
    avatar: fs.readFileSync(path.join(DATA, 'feed-avatar-x.bin')),
  })
  const savePair = (value: any, avatar = PNG) => {
    fs.writeFileSync(path.join(DATA, 'feed-record-backup-x.json'), JSON.stringify({ uri: 'at://x', cid: CID, value }))
    fs.writeFileSync(path.join(DATA, 'feed-avatar-x.bin'), avatar)
  }

  console.log('\n── restoreFeed')
  const rich = {
    ...withAvatar(), did: 'did:web:skyfeed', description: 'D', skyfeedBuilder: { blocks: [] },
    descriptionFacets: [{ index: { byteStart: 0, byteEnd: 1 }, features: [] }],
    acceptsInteractions: true, contentMode: 'app.bsky.feed.defs#contentModeVideo',
    labels: { $type: 'com.atproto.label.defs#selfLabels', values: [{ val: 'x' }] },
  }
  reset(null)
  savePair(rich)
  let s = await script('restoreFeed.ts', ['x'], [...SIGNIN, ['Type the rkey', 'x']])
  const put = state.puts[0]?.record ?? {}
  check('puts everything in the backup back', state.puts.length === 1 && put.acceptsInteractions === true &&
    put.contentMode === rich.contentMode && !!put.labels && !!put.descriptionFacets && put.createdAt === rich.createdAt, s.out)
  check('...under our service, without the SkyFeed block', put.did === SERVICE && !('skyfeedBuilder' in put))
  check('...demanding that nothing is there', state.puts[0]?.swapRecord === null)
  reset(null)
  savePair(rich)
  state.get = boom
  s = await script('restoreFeed.ts', ['x'], [...SIGNIN, ['Type the rkey', 'x']])
  check('a PDS that cannot answer is not "the record is gone"', state.puts.length === 0 && s.code !== 0, s.out)

  console.log('\n── setFeedDescription')
  reset({ cid: CID, value: { ...withAvatar(), description: 'old text' } })
  savePair({ ...withAvatar(), description: 'saved earlier' })
  fs.writeFileSync(path.join(DATA, 'feed-description-x.txt'), 'new text\n')
  s = await script('setFeedDescription.ts', ['x'], [...SIGNIN, ['Type the rkey', 'no']])
  check('an abandoned run leaves the restore pair alone',
    pair().record.value.description === 'saved earlier' && state.puts.length === 0, s.out)
  s = await script('setFeedDescription.ts', ['x'], [...SIGNIN, ['Type the rkey', 'x']])
  check('a finished one writes', state.puts[0]?.record.description === 'new text' && state.puts[0]?.swapRecord === CID, s.out)
  check('...and the pair holds what is now live', pair().record.value.description === 'new text')

  console.log('\n── repointFeed')
  const NEWER = Buffer.concat([PNG, Buffer.from('newer')])
  reset({ cid: CID, value: rich })
  savePair({ ...withAvatar(), description: 'saved earlier' })
  state.blob = { status: 200, bytes: NEWER }
  s = await script('repointFeed.ts', ['x'], [...SIGNIN, ['Type the rkey', 'no']])
  check('an abandoned run leaves the restore pair alone', pair().record.value.description === 'saved earlier', s.out)
  s = await script('repointFeed.ts', ['x'], [...SIGNIN, ['Type the rkey', 'x']])
  check('a finished one repoints', state.puts[0]?.record.did === SERVICE && !state.puts[0]?.record.skyfeedBuilder, s.out)
  check('...and refreshes BOTH halves of the pair',
    pair().record.value.did === SERVICE && pair().avatar.equals(NEWER))
  check('...with the original kept apart', backups().some((d) =>
    fs.readFileSync(path.join(DATA, d, 'x.json'), 'utf8').includes('skyfeedBuilder')))

  console.log('\n── setFeedAvatar')
  reset({ cid: CID, value: withAvatar() })
  fs.writeFileSync(path.join(DATA, 'feed-logo-x.png'), NEWER)
  state.blob = { status: 503 }
  s = await script('setFeedAvatar.ts', ['x'], [...SIGNIN, ['Type YES', 'YES']])
  check('an outgoing avatar that cannot be saved stops it', state.puts.length === 0 && s.code !== 0, s.out)
  state.blob = { status: 200, bytes: PNG }
  s = await script('setFeedAvatar.ts', ['x'], [...SIGNIN, ['Type YES', 'YES']])
  check('otherwise it is replaced', state.puts.length === 1 && pair().avatar.equals(NEWER), s.out)

  console.log('\n── publishFeed')
  const ANSWERS: [string, string][] = [
    ...SIGNIN, ['PDS', ''], ['short name', 'x'], ['display name', 'Mine'], ['description', ''], ['avatar', ''], ['video', ''],
  ]
  reset({ cid: CID, value: live({ createdAt: '2020-01-01T00:00:00.000Z' }) })
  s = await script('publishFeedGen.ts', [], [...ANSWERS, ['Replace it', 'no']])
  check('an existing feed is not replaced unasked', state.puts.length === 0, s.out)
  s = await script('publishFeedGen.ts', [], [...ANSWERS, ['Replace it', 'yes']])
  check('...and when asked, it is the one that was read', state.puts[0]?.swapRecord === CID &&
    state.puts[0]?.record.createdAt === '2020-01-01T00:00:00.000Z', s.out)
  reset(null)
  s = await script('publishFeedGen.ts', [], ANSWERS)
  check('a new one is written', state.puts[0]?.swapRecord === null && state.puts[0]?.record.displayName === 'Mine', s.out)

  console.log('\n── passwords are not shown')
  for (const [file, extra] of [['restoreFeed.ts', 'x'], ['setFeedDescription.ts', 'x'], ['repointFeed.ts', 'x'],
    ['setFeedAvatar.ts', 'x'], ['setupServiceDid.ts', ''], ['publishFeedGen.ts', '']] as const) {
    reset(null)
    savePair(withAvatar())
    fs.writeFileSync(path.join(DATA, 'feed-logo-x.png'), NEWER)
    fs.writeFileSync(path.join(DATA, 'feed-description-x.txt'), 'new text')
    state.get = boom
    const argv = JSON.stringify([process.execPath, '-r', 'ts-node/register', path.join(__dirname, file), ...(extra ? [extra] : [])])
    // Async: the PDS the script talks to is in this process.
    const p = spawn('python3', ['-c', `
import os, pty, sys, select, time
pid, fd = pty.fork()
if pid == 0:
    a = ${argv}
    os.execv(a[0], a)
out = b''
sent = 0
sys.stdout.reconfigure(line_buffering=True)
end = time.time() + 40
while time.time() < end:
    r, _, _ = select.select([fd], [], [], 1)
    if r:
        try: d = os.read(fd, 4096)
        except OSError: break
        if not d: break
        out += d
    low = out.lower()
    if sent == 0 and b'handle' in low: os.write(fd, b'a.example\\r'); sent = 1
    elif sent == 1 and b'password' in low.split(b'handle', 1)[1]:
        time.sleep(0.3); os.write(fd, b'hunter2hunter2\\r'); sent = 2; end = min(end, time.time() + 4)
sys.stdout.buffer.write(out)
os.kill(pid, 9)
`], { env: env({ FEEDGEN_HOSTNAME: 'feed.example.com' }) })
    let out = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (out += d))
    await new Promise((r) => p.on('close', r))
    check(file, /assword/.test(out) && !/hunter2/.test(out), out.slice(-200))
  }

  pds.close()
  fs.rmSync(DATA, { recursive: true, force: true })
  console.log(`\n${pass === total ? 'All' : `${pass} of`} ${total} checks passed`)
  process.exit(pass === total ? 0 : 1)
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
