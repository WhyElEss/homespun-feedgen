import fs from 'node:fs'
import path from 'node:path'
import dotenv from 'dotenv'
import FeedGenerator from './server'

const run = async () => {
  dotenv.config()
  const hostname = maybeStr(process.env.FEEDGEN_HOSTNAME) ?? 'example.com'
  const serviceDid =
    maybeStr(process.env.FEEDGEN_SERVICE_DID) ?? `did:web:${hostname}`
  const sqliteLocation = maybeStr(process.env.FEEDGEN_SQLITE_LOCATION) ?? ':memory:'
  if (sqliteLocation !== ':memory:') checkWritable(sqliteLocation)
  const server = FeedGenerator.create({
    port: maybeInt(process.env.FEEDGEN_PORT) ?? 3000,
    listenhost: maybeStr(process.env.FEEDGEN_LISTENHOST) ?? 'localhost',
    sqliteLocation,
    subscriptionEndpoint:
      maybeStr(process.env.FEEDGEN_SUBSCRIPTION_ENDPOINT) ??
      'wss://jetstream.us-east.bsky.network',
    publisherDid:
      maybeStr(process.env.FEEDGEN_PUBLISHER_DID) ?? 'did:example:alice',
    subscriptionReconnectDelay:
      maybeInt(process.env.FEEDGEN_SUBSCRIPTION_RECONNECT_DELAY) ?? 3000,
    hostname,
    serviceDid,
  })
  await server.start()

  let stopping = false
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      if (stopping) return
      stopping = true
      // Docker allows ten seconds before it kills; do not use them all.
      setTimeout(() => process.exit(1), 5000).unref()
      server.stop().then(
        () => process.exit(0),
        (err) => {
          console.error('could not stop cleanly', err)
          process.exit(1)
        },
      )
    })
  }
  console.log(
    `🤖 running feed generator at http://${server.cfg.listenhost}:${server.cfg.port}`,
  )
}

// The image does not run as root. A data directory that does is the one thing an
// upgrade trips over, and SQLite's own word for it — "readonly database" — says
// nothing about what to do.
const checkWritable = (location: string) => {
  const dir = path.dirname(location)
  for (const p of [dir, location]) {
    try {
      if (p === dir || fs.existsSync(p)) fs.accessSync(p, fs.constants.R_OK | fs.constants.W_OK)
    } catch {
      const uid = process.getuid?.() ?? 1000
      throw new Error(`cannot write to ${p}: on the host, run  sudo chown -R ${uid}:${uid} data`)
    }
  }
}

const maybeStr = (val?: string) => {
  if (!val) return undefined
  return val
}

const maybeInt = (val?: string) => {
  if (!val) return undefined
  const int = parseInt(val, 10)
  if (isNaN(int)) return undefined
  return int
}

run().catch((err) => {
  console.error('could not start:', err)
  process.exit(1)
})
