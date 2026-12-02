import dotenv from 'dotenv'
import fs from 'node:fs'
import path from 'node:path'
import { blobLink, getFeedRecord, sniffMime, updateFeedRecord } from '../src/adminPds'
import { signIn } from './signIn'

// Replaces the avatar of one or more feed records in place. Everything else —
// did, displayName, description, createdAt — is carried over untouched, and
// the AT-URI never changes, so likes and subscribers are unaffected.
//
// Every feed is done in a single run behind ONE login: with email 2FA enabled,
// a per-feed login means fishing a fresh code out of your inbox each time.
//
// Usage: ts-node scripts/setFeedAvatar.ts [rkey ...]
//   reads /data/feed-logo-<rkey>.png (or .jpg/.jpeg)
//   with no arguments: every rkey that has such a file
//
// Before writing, the current record and the current avatar blob are copied to
// /data/record-backup-<stamp>/ — no copy, no write. After it the canonical restore
// pair — /data/feed-record-backup-<rkey>.json and /data/feed-avatar-<rkey>.bin
// — is refreshed to the NEW state, so `restoreFeed <rkey>` keeps bringing the
// feed back exactly as it is live right now.

const MAX_BLOB_BYTES = 1_000_000 // app.bsky.feed.generator avatar maxSize

const DATA = () => process.env.FEEDGEN_DATA_DIR ?? '/data'

const findLogo = (rkey: string): string | undefined =>
  ['png', 'jpg', 'jpeg']
    .map((ext) => `${DATA()}/feed-logo-${rkey}.${ext}`)
    .find((p) => fs.existsSync(p))

const discoverRkeys = (): string[] =>
  fs
    .readdirSync(DATA())
    .map((f) => f.match(/^feed-logo-(.+)\.(png|jpe?g)$/)?.[1])
    .filter((k): k is string => !!k)
    .sort()

const run = async () => {
  dotenv.config()

  const publisherDid = process.env.FEEDGEN_PUBLISHER_DID
  if (!publisherDid) throw new Error('FEEDGEN_PUBLISHER_DID missing in .env')

  const rkeys = process.argv.slice(2).length ? process.argv.slice(2) : discoverRkeys()
  if (!rkeys.length) {
    throw new Error('no /data/feed-logo-<rkey>.png files found and no rkeys given')
  }

  // Read and validate every image up front — an abort here costs nothing, an
  // abort after two of four feeds are written leaves a half-changed set.
  const jobs = rkeys.map((rkey) => {
    const file = findLogo(rkey)
    if (!file) throw new Error(`no /data/feed-logo-${rkey}.{png,jpg,jpeg}`)
    const bytes = fs.readFileSync(file)
    const mimeType = sniffMime(bytes)
    if (bytes.length > MAX_BLOB_BYTES) {
      throw new Error(
        `${file} is ${bytes.length} bytes — over the ${MAX_BLOB_BYTES} byte avatar limit`,
      )
    }
    return { rkey, file, bytes, mimeType }
  })

  console.log(`Logos read and validated (${jobs.length}):`)
  for (const job of jobs) {
    console.log(
      `  ${job.rkey}  <- ${path.basename(job.file)} (${job.mimeType}, ${job.bytes.length} bytes)`,
    )
  }

  const { agent, ask, close } = await signIn()

  // Fetch every record first, so the plan printed below is the whole plan.
  const plan = await Promise.all(
    jobs.map(async (job) => ({ ...job, existing: await getFeedRecord(publisherDid, job.rkey, agent) })),
  )

  console.log('\nAbout to replace these avatars:')
  for (const p of plan) {
    const record = p.existing.value as Record<string, any>
    const old = record.avatar
    console.log(
      `  ${p.rkey}  ${record.displayName}\n` +
        `    from ${old ? `${blobLink(old)} (${old.mimeType}, ${old.size} bytes)` : 'no avatar'}\n` +
        `    to   ${path.basename(p.file)} (${p.mimeType}, ${p.bytes.length} bytes)`,
    )
  }

  const confirmed = await ask(`\nType YES to write all ${plan.length}: `)
  close()
  if (confirmed.trim() !== 'YES') {
    console.log('Aborted, nothing written.')
    return
  }

  // One failure stops the run with the rest unwritten, and says which went.
  for (const p of plan) {
    const { cid, backup } = await updateFeedRecord(agent, publisherDid, p.rkey, { avatar: p.bytes })
    console.log(`  ${p.rkey}: written (${cid}); as it was: ${backup}`)
  }

  console.log('\nDone. Clients cache avatars hard — expect a delay before the new ones show up.')
  for (const p of plan) {
    console.log(
      `Check: https://public.api.bsky.app/xrpc/app.bsky.feed.getFeedGenerator?feed=at://${publisherDid}/app.bsky.feed.generator/${p.rkey}`,
    )
  }
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
