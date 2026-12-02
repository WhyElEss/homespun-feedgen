import dotenv from 'dotenv'
import fs from 'node:fs'
import { getFeedRecord, updateFeedRecord } from '../src/adminPds'
import { signIn } from './signIn'

// Replaces a feed record's description in place. Everything else — did,
// displayName, avatar, createdAt — is carried over untouched, and the AT-URI
// never changes, so likes and subscribers are unaffected.
//
// Safety: the write is the admin page's own — the record is copied to
// record-backup-<stamp>/ first, swapRecord makes a concurrent edit fail the
// write instead of being clobbered, 5xx is retried (the PDS does return the
// occasional bare 500 on a payload it has no reason to reject) — and the text
// is checked against the lexicon's limits before asking for a password.
//
// NOTE: this changes the description and nothing else. It is NOT a way to move
// a feed up in feed search. A putRecord update does make the AppView reingest
// the record — the new description is served within minutes — but search
// ranking is a separate structure that does not move. Tested; don't reach for
// this expecting that.
//
// Usage: ts-node scripts/setFeedDescription.ts <rkey>
//   reads the new text from /data/feed-description-<rkey>.txt

const LIMIT_GRAPHEMES = 300
const LIMIT_BYTES = 3000

const graphemes = (s: string): number =>
  [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(s)].length

const run = async () => {
  dotenv.config()
  const rkey = process.argv[2]
  if (!rkey) {
    console.error('usage: setFeedDescription.ts <rkey>')
    process.exit(2)
  }

  const publisherDid = process.env.FEEDGEN_PUBLISHER_DID
  if (!publisherDid) throw new Error('FEEDGEN_PUBLISHER_DID missing in .env')

  const path = `${process.env.FEEDGEN_DATA_DIR ?? '/data'}/feed-description-${rkey}.txt`
  if (!fs.existsSync(path)) throw new Error(`${path} not found`)
  // A trailing newline from an editor is not part of the description.
  const next = fs.readFileSync(path, 'utf8').replace(/\n+$/, '')

  const g = graphemes(next)
  const b = Buffer.byteLength(next, 'utf8')
  console.log(`New description: ${g}/${LIMIT_GRAPHEMES} graphemes, ${b}/${LIMIT_BYTES} bytes`)
  if (g > LIMIT_GRAPHEMES || b > LIMIT_BYTES) {
    throw new Error('description exceeds the lexicon limits — refusing to write')
  }

  const { agent, ask, close } = await signIn()

  const record = (await getFeedRecord(publisherDid, rkey, agent)).value
  console.log(`Feed: ${record.displayName} (${rkey})`)

  if (record.description === next) {
    console.log('\nThe description is already exactly this — nothing to write.')
    close()
    return
  }

  console.log('\n--- current ---')
  console.log(record.description)
  console.log('\n+++ new +++')
  console.log(next)

  const confirmed = await ask(`\nType the rkey (${rkey}) to write: `)
  close()
  if (confirmed.trim() !== rkey) {
    console.log('Aborted, nothing written.')
    return
  }

  const { backup } = await updateFeedRecord(agent, publisherDid, rkey, { description: next })
  if (backup) console.log(`\nThe record as it was: ${backup}`)

  console.log('\nWritten. The AppView serves the new description within a few minutes.')
  console.log(
    `Check: curl -s "https://public.api.bsky.app/xrpc/app.bsky.feed.getFeedGenerator?feed=at://${publisherDid}/app.bsky.feed.generator/${rkey}"`,
  )
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
