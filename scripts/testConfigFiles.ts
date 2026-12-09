// Checks the files that decide how the service is built and run: nothing
// executes them in a test, and each of these has been wrong before.
// Usage: yarn test:config
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { KNOWN_INSTANCES } from '../src/adminJetstream'

let pass = 0
let total = 0
const check = (name: string, cond: boolean, detail = '') => {
  total++
  if (cond) pass++
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  [${detail}]` : ''}`)
}

const ROOT = path.join(__dirname, '..')
const file = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8')
const code = (f: string) => file(f).split('\n').filter((l) => !/^\s*(#|$)/.test(l)).join('\n')

console.log('\n── docker-compose.yml')
const compose = code('docker-compose.yml')
check('the port is published to this machine only',
  /- "127\.0\.0\.1:3000:3000"/.test(compose) && !/- "3000:3000"/.test(compose))
const services = compose.split(/\n(?=  [a-z])/).slice(1)
check('every service has a bounded log',
  services.length === 2 && services.every((s) => (/max-size:/.test(s) && /max-file:/.test(s)) || /logging: \*logging/.test(s)), `${services.length} services`)
check('the tunnel runs cloudflared:latest', /image: cloudflare\/cloudflared:latest/.test(compose))

console.log('\n── Dockerfile')
const docker = code('Dockerfile')
check('installs exactly what yarn.lock says', /yarn install .*--frozen-lockfile/.test(docker))
check('the service is process 1, so a stop reaches it', /^CMD \["node"/m.test(docker), docker.match(/^CMD.*/m)?.[0])
check('does not run as root', /^USER node$/m.test(docker))
check('says whether it is healthy', /^HEALTHCHECK /m.test(docker))
check('sets variables the current way', !/^ENV \w+ [^=]/m.test(docker))
const froms = [...docker.matchAll(/^FROM node:(\d+)(\S*)/gm)]
check('builds and runs on the same Node', froms.length === 2 && froms[0][1] === froms[1][1], froms.map((m) => m[0]).join(', '))
check('...and what ships is the slim image, without the compilers', froms[froms.length - 1]?.[2] === '-slim')
check('the service runs compiled, not through ts-node', /^CMD \["node", "dist\/index\.js"\]/m.test(docker) && /^RUN yarn -s build$/m.test(docker))
// The health check is a program: run it against an answer and against silence.
const health = docker.match(/CMD \["node", "-e", "(.*)"\]/)?.[1]
const runHealth = (port: number) =>
  spawnSync(process.execPath, ['-e', health ?? 'process.exit(9)'], { env: { ...process.env, FEEDGEN_PORT: String(port) } }).status
check('...and fails when nobody answers', runHealth(1) === 1, String(runHealth(1)))

console.log('\n── .dockerignore')
const ignore = code('.dockerignore').split('\n')
for (const p of ['**/node_modules', '**/.env*', '**/*.bak*', '**/*.log', '**/.DS_Store']) {
  check(`${p} at any depth`, ignore.includes(p))
}

console.log('\n── package.json and yarn.lock')
const pkg = JSON.parse(file('package.json'))
check('engines names the Node the image runs', pkg.engines.node === `>= ${docker.match(/FROM node:(\d+)/)?.[1]}`, pkg.engines.node)
check('...and so do the types', pkg.devDependencies['@types/node'].startsWith(`^${docker.match(/FROM node:(\d+)/)?.[1]}.`))
const lock = file('yarn.lock')
const locked = (name: string) =>
  [...lock.matchAll(new RegExp(`^"?${name}@[^\\n]*:\\n  version "([^"]+)"`, 'gm'))].map((m) => m[1])
const atLeast = (v: string, min: string) => {
  const [a, b] = [v, min].map((x) => x.split('.').map(Number))
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i]
  return true
}
// Reached by a request from anyone: the parser runs before the login check.
for (const [name, min] of [['body-parser', '1.20.9'], ['express', '4.22.3'], ['qs', '6.16.0'],
  ['path-to-regexp', '0.1.13'], ['proxy-addr', '2.0.8'], ['ws', '8.23.0']] as const) {
  const v = locked(name)
  check(`${name} is at least ${min}`, v.length > 0 && v.every((x) => atLeast(x, min)), v.join())
}
check('axios is not installed', locked('axios').length === 0)
const used = new Set<string>()
for (const dir of ['src', 'scripts']) {
  for (const f of fs.readdirSync(path.join(ROOT, dir), { recursive: true }) as string[]) {
    if (!/\.(ts|js)$/.test(f)) continue
    for (const m of file(path.join(dir, f)).matchAll(/(?:from|require\()\s*'([^'.][^']*)'/g)) {
      used.add(m[1].split('/').slice(0, m[1].startsWith('@') ? 2 : 1).join('/'))
    }
  }
}
const unused = Object.keys(pkg.dependencies).filter((d) => !used.has(d))
check('nothing is installed that nothing uses', unused.length === 0, unused.join())

console.log('\n── Jetstream')
// The four hosts https://bsky.network/docs/jetstream lists. Two of the names
// used before were not on it any more, and all four led to two machines.
const hosts = ['wss://jetstream.us-east.bsky.network', 'wss://jetstream.us-west.bsky.network',
  'wss://jetstream2.us-east.bsky.network', 'wss://jetstream1.us-west.bsky.network']
check('the instances offered are the documented ones', [...KNOWN_INSTANCES].sort().join() === [...hosts].sort().join(), KNOWN_INSTANCES.join())
const probe = file('scripts/probeJetstream.js')
check('...and the script probes the same', hosts.every((h) => probe.includes(`'${h}'`)) &&
  (probe.match(/wss:\/\//g) ?? []).length === hosts.length)
check('.env.example starts on one of them',
  hosts.includes(file('.env.example').match(/^FEEDGEN_SUBSCRIPTION_ENDPOINT="(.*)"/m)?.[1] ?? ''))

console.log('\n── a data directory that cannot be written')
const ro = fs.mkdtempSync(path.join(os.tmpdir(), 'bsky-feedgen-ro-'))
const r = spawnSync(process.execPath, ['-r', 'ts-node/register', path.join(ROOT, 'src/index.ts')], {
  encoding: 'utf8', timeout: 60000,
  env: { ...process.env, FEEDGEN_SQLITE_LOCATION: path.join(ro, 'missing', 'db.sqlite') },
})
check('stops the start, and says what to do', r.status === 1 && /chown/.test(r.stderr), r.stderr.slice(0, 200))
fs.rmSync(ro, { recursive: true, force: true })

console.log(`\n${pass === total ? 'All' : `${pass} of`} ${total} checks passed`)
process.exit(pass === total ? 0 : 1)
