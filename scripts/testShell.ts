// Drives the host-side shell scripts with a fake docker, curl and ssh on PATH.
// Usage: yarn test:shell
//
// Nothing here reaches a real docker daemon or the network. What is checked is
// the logic around them: what happens when a command fails, what is remembered
// between runs, and what is sent off the box.
import { execFileSync, spawn, spawnSync } from 'node:child_process'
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

const SCRIPTS = __dirname
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bsky-feedgen-shell-'))
const BIN = path.join(ROOT, 'bin')
const FAKE = path.join(ROOT, 'fake')
const CRON = path.join(ROOT, 'cron-tasks')
const PROJECT = path.join(ROOT, 'bsky-feedgen')
const DATA = path.join(PROJECT, 'data')
for (const d of [BIN, FAKE, CRON, DATA]) fs.mkdirSync(d, { recursive: true })

const bin = (name: string, body: string) =>
  fs.writeFileSync(path.join(BIN, name), `#!/usr/bin/env bash\n${body}`, { mode: 0o755 })

bin('docker', `
echo "$*" >> "$FAKE/docker.log"
case "$*" in
  *"config --services"*) [ -f "$FAKE/docker-down" ] && exit 1; echo bsky-feedgen; echo cloudflared-bsky-feedgen ;;
  *purgePosts*)
    [ -f "$FAKE/docker-down" ] && exit 1
    mode=x; feed=x; step=dry
    while [ $# -gt 0 ]; do
      case "$1" in --rejected) mode=rejected;; --blocked) mode=blocked;; --apply) step=apply;; --feed) feed="$2";; esac
      shift
    done
    f="$FAKE/out-$mode-$feed-$step"
    [ -f "$FAKE/slow" ] && sleep 2
    if [ -f "$f" ]; then cat "$f"; else echo '{"count":0,"stored":100}'; fi ;;
  *newest-cursor*)
    [ -f "$FAKE/docker-down" ] && exit 1
    cat "$FAKE/cursor" 2>/dev/null ;;
  *"exec -T bsky-feedgen node -e"*) python3 -c "import sqlite3;sqlite3.connect('data/_bk.sqlite').execute('create table post(feed,indexedAt)').connection.commit()" ;;
  *"exec -T bsky-feedgen node scripts/applyDeletes.js"*)
    [ -f "$FAKE/docker-down" ] && exit 1
    FEEDGEN_SQLITE_LOCATION="$STANDBY_DB" node "$SCRIPTS/applyDeletes.js" ;;
  *" logs "*) cat "$FAKE/service.log" 2>/dev/null ;;
esac
`)
bin('curl', `
echo "$*" >> "$FAKE/curl.log"
case "$*" in
  *getList*)
    l=""; c=""
    for a in "$@"; do case "$a" in list=*) l="\${a##*/}";; cursor=*) c="\${a#cursor=}";; esac; done
    [ -f "$FAKE/list-$l$c" ] || exit 22
    cat "$FAKE/list-$l$c" ;;
  *getRecord*|*plc.directory*) exit 22 ;;
  *describeFeedGenerator*) cat "$FAKE/site" 2>/dev/null || exit 22 ;;
  *) [ -f "$FAKE/ntfy-down" ] && exit 22; echo "$*" >> "$FAKE/ntfy.log" ;;
esac
exit 0
`)

// The suite runs as an ordinary user in the image; backupAll.sh asks for root.
bin('sudo', `
[ "$1" = -n ] && shift
exec "$@"
`)
// The other end of the wire: the forced command, as sshd would run it.
bin('ssh', `
echo "$*" >> "$FAKE/ssh.log"
[ -f "$FAKE/ssh-down" ] && { echo "ssh: connect to host standby: timed out" >&2; exit 255; }
SSH_ORIGINAL_COMMAND="\${!#}" FEEDGEN_PROJECT="$STANDBY_PROJECT" bash "$SCRIPTS/accept-standby.sh"
`)
const STANDBY = path.join(ROOT, 'standby')
const STANDBY_DATA = path.join(STANDBY, 'data')
const STANDBY_DB = path.join(STANDBY_DATA, 'db.sqlite')
fs.mkdirSync(STANDBY_DATA, { recursive: true })

const wipe = () => {
  for (const d of [FAKE, CRON, DATA]) {
    for (const f of fs.readdirSync(d)) fs.rmSync(path.join(d, f), { recursive: true })
  }
}
const fake = (name: string, body = '') => fs.writeFileSync(path.join(FAKE, name), body)
const unfake = (name: string) => fs.rmSync(path.join(FAKE, name), { force: true })
const read = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '')
const lines = (f: string) => read(f).split('\n').filter(Boolean)
const ntfy = () => lines(path.join(FAKE, 'ntfy.log'))
const sweeps = () => lines(path.join(FAKE, 'docker.log')).filter((l) => l.includes('purgePosts'))
const forget = (name: string) => unfake(name)

const env = (extra: Record<string, string> = {}) => ({
  ...process.env,
  PATH: `${BIN}:${process.env.PATH}`,
  FAKE,
  NTFY_TOPIC: 'topic',
  SCRIPTS,
  STANDBY_PROJECT: STANDBY,
  STANDBY_DB,
  ...extra,
})
const sh = (script: string, opts: { args?: string[]; input?: string; env?: Record<string, string> } = {}) =>
  spawnSync('bash', [script, ...(opts.args ?? [])], {
    env: env(opts.env), input: opts.input ?? '', encoding: 'utf8', timeout: 60000,
  })

const LIST = (id: string) => `at://did:plc:lists/app.bsky.graph.list/${id}`
const setFilters = (tag: string, lists: Record<string, string | undefined> = { a: 'one', b: 'two' }) =>
  fs.writeFileSync(path.join(DATA, 'filters.json'), JSON.stringify({
    tag,
    feeds: Object.fromEntries(Object.entries(lists).map(([k, l]) => [k, l ? { excludeListUri: LIST(l) } : {}])),
  }))
const setList = (id: string, dids: string[], cursor?: string) =>
  fake(`list-${id}`, JSON.stringify({ items: dids.map((did) => ({ subject: { did } })), cursor }))

const autoPurge = (extra: Record<string, string> = {}) => {
  fs.copyFileSync(path.join(SCRIPTS, 'auto-purge.sh'), path.join(CRON, 'auto-purge.sh'))
  return sh(path.join(CRON, 'auto-purge.sh'), { env: extra })
}
const apLog = () => read(path.join(CRON, 'auto-purge.log'))
const baseline = () => {
  wipe()
  setFilters('0')
  setList('one', ['did:plc:x'])
  setList('two', ['did:plc:y'])
  autoPurge()
}

const testAutoPurge = () => {
  console.log('\n── auto-purge: what triggers a sweep')
  baseline()
  check('the first run records a baseline and sweeps nothing', sweeps().length === 0, apLog())
  autoPurge()
  check('an unchanged box sweeps nothing', sweeps().length === 0)
  setFilters('1')
  autoPurge()
  check('a filter change sweeps every feed once', sweeps().length === 2 && sweeps().every((l) => l.includes('--rejected')), sweeps().join(';'))
  autoPurge()
  check('...and only once', sweeps().length === 2)

  console.log('\n── auto-purge: a list belongs to its own feeds')
  baseline()
  setList('two', ['did:plc:y', 'did:plc:z'])
  autoPurge()
  check('a list change sweeps the feeds that use that list',
    sweeps().length === 1 && sweeps()[0].includes('--blocked') && sweeps()[0].includes('--feed b'), sweeps().join(';'))

  // The old hash was of the UNION, so an account already on another feed's list
  // changed nothing and was never swept from this one.
  baseline()
  setList('two', ['did:plc:y', 'did:plc:x'])
  autoPurge()
  check('an account another list already had still counts', sweeps().length === 1, sweeps().join(';'))

  baseline()
  setFilters('1')
  unfake('list-two')
  autoPurge()
  check('an unreachable list does not hold up a filter change',
    sweeps().filter((l) => l.includes('--rejected')).length === 2, sweeps().join(';'))
  setList('two', ['did:plc:y'])
  forget('docker.log')
  autoPurge()
  check('...and its return alone is not a change', sweeps().length === 0, sweeps().join(';'))

  baseline()
  fake('list-one', JSON.stringify({ items: [{ subject: null }, { subject: { did: 'did:plc:x' } }] }))
  autoPurge()
  check('a list entry with no account is skipped', sweeps().length === 0 && !/WARN/.test(apLog()), apLog())

  baseline()
  fake('list-one', JSON.stringify({ items: [], cursor: 'same' }))
  fake('list-onesame', JSON.stringify({ items: [], cursor: 'same' }))
  forget('curl.log')
  autoPurge()
  const asked = lines(path.join(FAKE, 'curl.log')).filter((l) => l.includes('getList')).length
  check('a cursor that repeats does not loop', asked < 10, `${asked} requests`)

  console.log('\n── auto-purge: a failed sweep is not forgotten')
  baseline()
  setFilters('1')
  fake('docker-down')
  autoPurge()
  check('a failed dry run is reported', /ERROR/.test(apLog()) && ntfy().length === 1, apLog())
  unfake('docker-down')
  forget('docker.log')
  autoPurge()
  check('...and done on the next run', sweeps().length === 2, sweeps().join(';'))
  forget('docker.log')
  autoPurge()
  check('...then not again', sweeps().length === 0)

  baseline()
  setFilters('1')
  fake('out-rejected-a-dry', '{"count":3,"stored":100}')
  fake('out-rejected-a-apply', 'not json')
  autoPurge()
  forget('docker.log')
  fake('out-rejected-a-apply', '{"count":3,"stored":100,"applied":true}')
  autoPurge()
  check('a failed apply is retried for that feed only',
    sweeps().length === 2 && sweeps().every((l) => l.includes('--feed a')), sweeps().join(';'))
  check('...and then logged as deleted', /--rejected a: deleted 3 of 100/.test(apLog()), apLog())

  // A feed taken out of the config cannot be swept, and would fail forever.
  baseline()
  setFilters('1')
  fake('docker-down')
  autoPurge()
  unfake('docker-down')
  setFilters('2', { a: 'one' })
  forget('docker.log')
  autoPurge()
  check('a feed that is gone is owed nothing', !sweeps().some((l) => l.includes('--feed b')) && sweeps().length === 1, sweeps().join(';'))

  console.log('\n── auto-purge: the cap')
  baseline()
  setFilters('1')
  fake('out-rejected-a-dry', '{"count":30,"stored":100}')
  autoPurge()
  check('a large sweep is withheld', !sweeps().some((l) => l.includes('--apply')) && /WITHHELD/.test(apLog()), apLog())
  check('...and shown to the page', /"feed":"a"/.test(read(path.join(DATA, 'auto-purge-withheld.jsonl'))))
  forget('docker.log')
  autoPurge()
  check('...and waits for a human', sweeps().length === 0)

  baseline()
  setFilters('1')
  fake('out-rejected-a-dry', '{"count":5,"stored":100}')
  fake('out-rejected-a-apply', '{"count":60,"stored":100,"applied":false,"refused":true}')
  autoPurge()
  const apply = sweeps().find((l) => l.includes('--apply')) ?? ''
  check('the cap goes along with the delete itself', / --max 5( |$)/.test(apply), apply)
  check('...and a delete that grew past it is withheld',
    /WITHHELD, would delete 60 of 100/.test(apLog()) && !/deleted/.test(apLog()), apLog())

  console.log('\n── auto-purge: one at a time')
  baseline()
  setFilters('1')
  fake('slow')
  fs.copyFileSync(path.join(SCRIPTS, 'auto-purge.sh'), path.join(CRON, 'auto-purge.sh'))
  const first = spawn('bash', [path.join(CRON, 'auto-purge.sh')], { env: env(), stdio: 'ignore' })
  const t0 = Date.now()
  while (!sweeps().length && Date.now() - t0 < 5000) execFileSync('sleep', ['0.05'])
  const before = sweeps().length
  autoPurge()
  const during = sweeps().length
  check('a second run while one is going does nothing', before === 1 && during === 1, `${before} -> ${during}`)
  return new Promise<void>((resolve) => first.on('exit', () => resolve()))
}

const testAutoPurgeNotices = () => {
  console.log('\n── auto-purge: what gets sent')
  baseline()
  setFilters('1')
  fake('out-rejected-a-dry', '{"count":30,"stored":100}')
  autoPurge()
  setFilters('2')
  fake('out-rejected-b-dry', '{"count":40,"stored":100}')
  autoPurge()
  check('one reason does not silence another', ntfy().length === 2, ntfy().join(';'))
  setFilters('3')
  autoPurge()
  check('...but the same one is not repeated', ntfy().length === 2, ntfy().join(';'))
  check('the default server is ntfy.sh', ntfy()[0].includes('https://ntfy.sh/topic'), ntfy()[0])
  baseline()
  setFilters('1')
  fake('out-rejected-a-dry', '{"count":30,"stored":100}')
  autoPurge({ NTFY_URL: 'https://ntfy.example' })
  check('...and can be another', ntfy()[0].includes('https://ntfy.example/topic'), ntfy()[0])

  console.log('\n── auto-purge: the follow-up after a block')
  baseline()
  setList('two', ['did:plc:y', 'did:plc:z'])
  autoPurge()
  forget('docker.log')
  autoPurge()
  check('it waits for the service to re-read the lists', sweeps().length === 0)
  fake('service.log', `exclude list ${LIST('one')}: 1 accounts\nexclude list ${LIST('two')}: 2 accounts\n`)
  fake('docker-down')
  autoPurge()
  unfake('docker-down')
  forget('docker.log')
  autoPurge()
  check('a follow-up that failed is done later', sweeps().some((l) => l.includes('--blocked') && l.includes('--feed b')), sweeps().join(';'))

  console.log('\n── auto-purge: files stay bounded, and the old state file is read')
  baseline()
  fs.writeFileSync(path.join(CRON, 'auto-purge.log'), 'x\n'.repeat(9000))
  fs.writeFileSync(path.join(DATA, 'auto-purge-withheld.jsonl'), '{}\n'.repeat(2000))
  autoPurge()
  check('the log is trimmed', lines(path.join(CRON, 'auto-purge.log')).length <= 2100)
  check('...and the list of withheld sweeps', lines(path.join(DATA, 'auto-purge-withheld.jsonl')).length <= 500)

  baseline()
  const st = path.join(CRON, 'auto-purge.state')
  const fh = lines(st)[0]
  fs.writeFileSync(st, `${fh}\n${'0'.repeat(64)}\n\n`)
  autoPurge()
  check('a state file from the previous version is not a filter change',
    !sweeps().some((l) => l.includes('--rejected')), sweeps().join(';'))
  forget('docker.log')
  autoPurge()
  check('...and is brought up to date once', sweeps().length === 0)
}

const testSync = () => {
  const sync = (extra: Record<string, string> = {}) => {
    fs.copyFileSync(path.join(SCRIPTS, 'sync-standby.sh'), path.join(CRON, 'sync-standby.sh'))
    return sh(path.join(CRON, 'sync-standby.sh'), { env: { STANDBY: 'root@standby', STANDBY_KEY: '/k', ...extra } })
  }
  const log = () => read(path.join(CRON, 'sync-standby.log'))
  const post = (k: string) => `at://did:plc:abc/app.bsky.feed.post/${k}`
  const stamp = (agoDays: number) =>
    new Date(Date.now() - agoDays * 86400e3).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  const dump = (agoDays: number, rows: any[]) =>
    fs.writeFileSync(path.join(DATA, `purged-${stamp(agoDays)}.json`), JSON.stringify(rows))
  const row = (k: string, why = 'deleted by hand', feed = 'a') => ({ uri: post(k), feed, why, handle: 'h', text: 'secret text' })
  const start = () => {
    wipe()
    for (const f of fs.readdirSync(STANDBY_DATA)) fs.rmSync(path.join(STANDBY_DATA, f), { recursive: true })
    const db = new Database(STANDBY_DB)
    db.exec('create table post (uri text, cid text, indexedAt text, feed text, primary key (uri, feed))')
    for (const k of ['one', 'two', 'three']) for (const f of ['a', 'b']) {
      db.prepare('insert into post values (?, ?, ?, ?)').run(post(k), 'c', '2026-01-01T00:00:00.000Z', f)
    }
    db.close()
    setFilters('1')
    fs.copyFileSync(path.join(DATA, 'filters.json'), path.join(STANDBY_DATA, 'filters.json'))
  }
  const stored = () => {
    const db = new Database(STANDBY_DB, { readonly: true })
    const r = db.prepare('select feed, uri from post order by feed, uri').all() as any[]
    db.close()
    return r.map((x) => `${x.feed}/${x.uri.split('/').pop()}`).join(' ')
  }
  const ALL = 'a/one a/three a/two b/one b/three b/two'

  console.log('\n── the standby: filters')
  start()
  let r = sync()
  check('nothing new leaves the log empty', r.status === 0 && log() === '', `rc ${r.status} ${log()} ${r.stderr}`)
  setFilters('2')
  sync()
  check('a change arrives', read(path.join(STANDBY_DATA, 'filters.json')).includes('"2"') && /updated/.test(log()), log())
  check('...with the previous one kept', read(path.join(STANDBY_DATA, 'filters.json.prev')).includes('"1"'))
  fs.writeFileSync(path.join(DATA, 'filters.json'), '{"feeds":')
  r = sync()
  check('a broken file does not', read(path.join(STANDBY_DATA, 'filters.json')).includes('"2"') && r.status !== 0)
  fs.writeFileSync(path.join(DATA, 'filters.json'), '[]')
  r = sync()
  check('...nor does JSON that is not a config', read(path.join(STANDBY_DATA, 'filters.json')).includes('"2"') && r.status !== 0)
  check('...and leaves no temporary files behind',
    fs.readdirSync(STANDBY_DATA).sort().join() === 'db.sqlite,filters.json,filters.json.prev', fs.readdirSync(STANDBY_DATA).join())
  start()
  fake('ssh-down')
  r = sync()
  check('a failure is the exit code, and is logged', r.status !== 0 && /timed out/.test(log()), `rc ${r.status} ${log()}`)
  check('no terminal is asked for', lines(path.join(FAKE, 'ssh.log')).every((l) => l.startsWith('-T ')))
  fs.writeFileSync(path.join(CRON, 'sync-standby.log'), 'x\n'.repeat(9000))
  sync()
  check('the log is trimmed', lines(path.join(CRON, 'sync-standby.log')).length <= 1100)

  console.log('\n── the standby: posts deleted by hand')
  start()
  dump(0, [row('one')])
  r = sync()
  check('a post deleted here is deleted there, from that feed only',
    stored() === 'a/three a/two b/one b/three b/two', `${stored()} | ${log()} | ${r.stderr}`)
  check('...and logged', /deleted 1/.test(log()), log())
  check('...with a dump there too', fs.readdirSync(STANDBY_DATA).some((f) => /^purged-\d{8}T\d{6}Z\.json$/.test(f)))
  const before = log()
  sync()
  check('sending it again changes nothing', log() === before && r.status === 0)

  start()
  dump(0, [row('one', 'on moderation list'), row('two', 'excludePatterns "x"')])
  sync()
  check('what a sweep removed is the standby\'s own business', stored() === ALL, stored())
  dump(1, [row('two', 'author'), row('three', 'named uri', 'b')])
  sync()
  check('a purge by name or by author counts as by hand', stored() === 'a/one a/three b/one b/two', stored())
  start()
  dump(30, [row('one')])
  sync()
  check('an old one is not sent any more', stored() === ALL)
  start()
  fs.writeFileSync(path.join(DATA, `purged-${stamp(0)}.json`), '{broken')
  dump(1, [row('one')])
  r = sync()
  check('a damaged dump does not hide the others', stored().startsWith('a/three'), stored())
  start()
  dump(0, [row('one')])
  fake('docker-down')
  r = sync()
  check('a standby that cannot apply it says so', r.status !== 0 && log() !== '', log())
  unfake('docker-down')
  sync()
  check('...and gets it next time', stored().startsWith('a/three'), stored())

  console.log('\n── the standby: what the key can do')
  const raw = (command: string, input: string) =>
    spawnSync('bash', [path.join(SCRIPTS, 'accept-standby.sh')], {
      env: { ...env(), SSH_ORIGINAL_COMMAND: command, FEEDGEN_PROJECT: STANDBY }, input, encoding: 'utf8',
    })
  start()
  check('no other command', raw('cat /etc/passwd', '').status !== 0)
  check('no line that is not a feed and a post',
    raw('deletes', `a\t${post('one')}\na\t'; drop table post; --\n`).status !== 0 && stored() === ALL, stored())
  check('not a whole feed at once',
    raw('deletes', `a\t${post('one')}\n`.repeat(501)).status !== 0 && stored() === ALL)
  check('an empty list is nothing to do', raw('deletes', '').stdout.trim() === 'unchanged')
  // The receiver this replaces took anything that parsed as JSON for a config.
  check('and the list is not JSON, so the old receiver refuses it', (() => {
    try { JSON.parse(`a\t${post('one')}\n`); return false } catch { return true }
  })())
}

const testWatch = () => {
  const URL = 'https://feed.example/xrpc/app.bsky.feed.describeFeedGenerator'
  const watch = (extra: Record<string, string> = {}) => {
    fs.copyFileSync(path.join(SCRIPTS, 'watch-feed.sh'), path.join(CRON, 'watch-feed.sh'))
    return sh(path.join(CRON, 'watch-feed.sh'), { env: { WATCH_URL: URL, ...extra } })
  }
  const up = () => fake('site', '{"did":"did:plc:x","feeds":[]}')
  const down = () => unfake('site')
  const age = (seconds: number) => {
    const f = path.join(CRON, 'watch-feed.state')
    fs.writeFileSync(f, read(f).replace(/\d{9,}/g, (t) => String(Number(t) - seconds)))
  }

  console.log('\n── watching the public address')
  wipe()
  up()
  watch()
  check('an answer says nothing', ntfy().length === 0)
  down()
  watch()
  check('one missed answer says nothing', ntfy().length === 0)
  watch()
  check('two in a row do', ntfy().length === 1 && /DOWN/.test(ntfy()[0]), ntfy().join(';'))
  check('...without the address', !ntfy().join().includes('feed.example'))
  watch()
  check('...once', ntfy().length === 1)
  age(7 * 3600)
  watch()
  check('...and again after six hours', ntfy().length === 2)
  up()
  watch()
  check('coming back is said', ntfy().length === 3 && /back/.test(ntfy()[2]), ntfy().join(';'))
  watch()
  check('...once', ntfy().length === 3)

  wipe()
  fake('site', '<html>a parked page</html>')
  watch()
  watch()
  check('a page that is not the service is not the service', ntfy().length === 1)

  wipe()
  fake('ntfy-down')
  watch()
  watch()
  unfake('ntfy-down')
  watch()
  check('a message that did not go out is sent the next time', ntfy().length === 1, ntfy().join(';'))
  check('another server can be used', (() => {
    wipe(); watch({ NTFY_URL: 'https://n.example' }); watch({ NTFY_URL: 'https://n.example' })
    return ntfy()[0]?.includes('https://n.example/topic')
  })())
  wipe()
  check('no address to watch is an error', watch({ WATCH_URL: '' }).status !== 0)
}

const testIngest = () => {
  const ingest = (extra: Record<string, string> = {}) => {
    fs.copyFileSync(path.join(SCRIPTS, 'watch-ingest.sh'), path.join(CRON, 'watch-ingest.sh'))
    return sh(path.join(CRON, 'watch-ingest.sh'), { env: { WATCH_INGEST_NAME: 'box1', ...extra } })
  }
  // The cursor is microseconds of event time; the age is what is tested.
  const seen = (secondsAgo: number) => fake('cursor', `${(Math.floor(Date.now() / 1000) - secondsAgo) * 1000000}\n`)
  const age = (seconds: number) => {
    const f = path.join(CRON, 'watch-ingest.state')
    fs.writeFileSync(f, read(f).replace(/\d{9,}/g, (t) => String(Number(t) - seconds)))
  }

  console.log('\n── watching the ingest cursor')
  wipe()
  seen(2)
  check('a moving cursor says nothing', ingest().status === 0 && ntfy().length === 0)
  check('...and is read from the project next to cron-tasks',
    lines(path.join(FAKE, 'docker.log')).some((l) => l.includes('compose exec -T bsky-feedgen node -e')))
  seen(3600)
  check('one stale reading says nothing', ingest().status !== 0 && ntfy().length === 0)
  ingest()
  check('two in a row do, naming the box and the age',
    ntfy().length === 1 && /box1 has STOPPED/.test(ntfy()[0]) && /60 min old/.test(ntfy()[0]), ntfy().join(';'))
  ingest()
  check('...once', ntfy().length === 1)
  age(7 * 3600)
  ingest()
  check('...and again after six hours', ntfy().length === 2)
  seen(1)
  ingest()
  check('moving again is said', ntfy().length === 3 && /box1 is moving again/.test(ntfy()[2]), ntfy().join(';'))
  ingest()
  check('...once', ntfy().length === 3)

  wipe()
  seen(2)
  ingest()
  seen(300)
  ingest(); ingest()
  check('a restart still catching up, under the limit, is not an alarm', ntfy().length === 0)
  seen(700)
  ingest(); ingest()
  check('the limit is ten minutes', ntfy().length === 1, ntfy().join(';'))
  wipe()
  seen(120)
  ingest({ WATCH_INGEST_MAX_AGE: '60' }); ingest({ WATCH_INGEST_MAX_AGE: '60' })
  check('...unless another is named', ntfy().length === 1)

  wipe()
  fake('docker-down')
  ingest(); ingest()
  check('a service that cannot be asked is reported too',
    ntfy().length === 1 && /could not read the cursor/.test(ntfy()[0]), ntfy().join(';'))
  unfake('docker-down')
  fake('cursor', 'Error: something\n')
  ingest()
  check('...and so is an answer that is not a number', ntfy().length === 1 && read(path.join(CRON, 'watch-ingest.state')).startsWith('3 '))

  wipe()
  seen(3600)
  fake('ntfy-down')
  ingest(); ingest()
  unfake('ntfy-down')
  ingest()
  check('a message that did not go out is sent the next time', ntfy().length === 1, ntfy().join(';'))
  wipe()
  seen(3600)
  ingest({ NTFY_URL: 'https://n.example' }); ingest({ NTFY_URL: 'https://n.example' })
  check('another server can be used', ntfy()[0]?.includes('https://n.example/topic'), ntfy().join(';'))
  wipe()
  seen(3600)
  ingest({ WATCH_INGEST_PROJECT: path.join(ROOT, 'nowhere') }); ingest({ WATCH_INGEST_PROJECT: path.join(ROOT, 'nowhere') })
  check('no project to read is reported, not silent', /could not read/.test(ntfy()[0] ?? ''), ntfy().join(';'))
}

const testBackup = () => {
  console.log('\n── backups')
  wipe()
  fs.rmSync(path.join(ROOT, 'backups'), { recursive: true, force: true })
  fs.mkdirSync(path.join(PROJECT, 'scripts'), { recursive: true })
  fs.copyFileSync(path.join(SCRIPTS, 'backupAll.sh'), path.join(PROJECT, 'scripts', 'backupAll.sh'))
  fs.chmodSync(path.join(PROJECT, 'scripts', 'backupAll.sh'), 0o755)
  fs.writeFileSync(path.join(PROJECT, '.env'), 'FEEDGEN_PUBLISHER_DID="did:plc:me"\n')
  fs.writeFileSync(path.join(PROJECT, 'docker-compose.yml'), 'services: {}\n')
  setFilters('1')
  const out = path.join(ROOT, 'backups')
  const b = sh(path.join(PROJECT, 'scripts', 'backupAll.sh'), { args: [out] })
  const bundle = fs.existsSync(out) ? path.join(out, fs.readdirSync(out)[0] ?? 'none') : ''
  check('a bundle is made', b.status === 0 && fs.existsSync(path.join(bundle, 'SHA256SUMS')), (b.stdout + b.stderr).slice(-500))

  // The instructions are run, not read: that is what they are for.
  const md = read(path.join(bundle, 'RESTORE.md'))
  const blocks = [...md.matchAll(/^## (Restore[^\n]*)\n[\s\S]*?```bash\n([\s\S]*?)```/gm)]
  const follow = (title: string, home: string) => {
    const body = blocks.find((m) => m[1].includes(title))?.[2] ?? 'exit 9'
    return spawnSync('bash', ['-e'], {
      env: { ...env(), HOME: home, BUNDLE: bundle }, cwd: '/', encoding: 'utf8',
      input: body.replace(/^BUNDLE=.*$/m, `BUNDLE='${bundle}'`),
    })
  }
  const whole = follow('whole box', path.join(ROOT, 'newhome'))
  check('its whole-box instructions work from anywhere',
    whole.status === 0 && fs.existsSync(path.join(ROOT, 'newhome/bsky-feedgen/data/db.sqlite')) &&
      fs.existsSync(path.join(ROOT, 'newhome/bsky-feedgen/.env')), whole.stderr)

  const home = path.join(ROOT, 'oldhome')
  fs.mkdirSync(path.join(home, 'bsky-feedgen/data'), { recursive: true })
  for (const f of ['db.sqlite', 'db.sqlite-journal', 'db.sqlite-wal', 'db.sqlite-shm']) {
    fs.writeFileSync(path.join(home, 'bsky-feedgen/data', f), 'stale')
  }
  fake('docker.log')
  const only = follow('only the database', home)
  // A journal left by the old database would be replayed INTO the new one.
  check('restoring the database clears what the old one left',
    only.status === 0 && fs.readdirSync(path.join(home, 'bsky-feedgen/data')).join() === 'db.sqlite' &&
      read(path.join(home, 'bsky-feedgen/data/db.sqlite')) !== 'stale',
    `${only.stderr} ${fs.readdirSync(path.join(home, 'bsky-feedgen/data')).join()}`)
  const calls = lines(path.join(FAKE, 'docker.log'))
  check('...between a stop and a start', /stop/.test(calls[0] ?? '') && /start/.test(calls[calls.length - 1] ?? ''), calls.join(';'))

  fs.copyFileSync(path.join(SCRIPTS, 'bsky-feedgen-backup.sh'), path.join(CRON, 'bsky-feedgen-backup.sh'))
  fs.rmSync(path.join(PROJECT, '.env'))
  sh(path.join(CRON, 'bsky-feedgen-backup.sh'), { env: { NTFY_URL: 'https://n.example' } })
  check('a failed nightly is reported to the server that was named',
    ntfy().length === 1 && ntfy()[0].includes('https://n.example/topic'), ntfy().join(';'))
}

const done = () => {
  fs.rmSync(ROOT, { recursive: true, force: true })
  console.log(`\n${pass === total ? 'All' : `${pass} of`} ${total} checks passed`)
  process.exit(pass === total ? 0 : 1)
}

const main = async () => {
  await testAutoPurge()
  testAutoPurgeNotices()
  testSync()
  testWatch()
  testIngest()
  testBackup()
}

main().then(done).catch((err) => {
  console.error(err)
  process.exit(1)
})
