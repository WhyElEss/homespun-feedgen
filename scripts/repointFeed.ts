import dotenv from 'dotenv'
import { backupBefore, currentAvatar, getFeedRecord, putFeedRecord, refreshRestorePair } from '../src/adminPds'
import { signIn } from './signIn'

// Repoints an existing SkyFeed-published feed record at our own feed
// generator, preserving the AT-URI — and with it every subscriber and like.
//
// Deliberately minimal compared to migrateFeedRecord.ts: displayName,
// description, avatar and createdAt are left exactly as published. Only two
// things change:
//   did              -> our service DID
//   skyfeedBuilder   -> removed
//
// Dropping skyfeedBuilder also takes the feed's regexes out of public view,
// and stops SkyFeed from being able to edit the feed. The original record and
// its avatar are copied to record-backup-<stamp>/ before anything is written,
// and once it is, the pair restoreFeed reads is made to match what is live.
//
// Usage: ts-node scripts/repointFeed.ts <rkey>

const run = async () => {
  dotenv.config()
  const rkey = process.argv[2]
  if (!rkey) {
    console.error('usage: repointFeed.ts <rkey>')
    process.exit(2)
  }

  const serviceDid = process.env.FEEDGEN_SERVICE_DID
  const publisherDid = process.env.FEEDGEN_PUBLISHER_DID
  if (!serviceDid || !publisherDid) {
    throw new Error('FEEDGEN_SERVICE_DID / FEEDGEN_PUBLISHER_DID missing in .env')
  }

  const { agent, ask, close } = await signIn()

  const existing = await getFeedRecord(publisherDid, rkey, agent)
  const record = { ...existing.value }

  console.log(`Feed:            ${record.displayName}`)
  console.log(`rkey:            ${rkey}`)
  console.log(`Current service: ${record.did}`)
  console.log(`New service:     ${serviceDid}`)
  console.log(`Avatar:          ${record.avatar ? 'kept as published' : 'none'}`)
  console.log(
    `skyfeedBuilder:  ${record.skyfeedBuilder ? 'present — will be removed' : 'absent'}`,
  )

  if (record.did === serviceDid) {
    console.log('\nThis feed already points at our service. Nothing to do.')
    close()
    return
  }
  if (!record.skyfeedBuilder) {
    console.log(
      '\nWARNING: no skyfeedBuilder block — this record may not be a SkyFeed feed.',
    )
  }

  console.log(
    '\nDo NOT touch this feed in SkyFeed — not before, not after. Both its ' +
      '"unpublish" button AND removing the feed from its builder list DELETE ' +
      'the live record (and the PDS then garbage-collects the avatar blob). ' +
      'Repoint first, then leave the orphaned entry in SkyFeed alone.\n' +
      'If the record does get deleted: scripts/restoreFeed.ts recreates it ' +
      'at the same rkey from the saved pair in data/, and likes survive.',
  )
  const confirmed = await ask(`Type the rkey (${rkey}) to repoint: `)
  close()
  if (confirmed.trim() !== rkey) {
    console.log('Aborted, nothing written.')
    return
  }

  const avatar = await currentAvatar(publisherDid, record)
  const backup = backupBefore(rkey, existing, avatar)
  if (!backup) throw new Error('could not write a copy of the record first — nothing was changed')
  console.log(`The record as it was: ${backup}`)

  record.did = serviceDid
  delete record.skyfeedBuilder

  // swapRecord: fail instead of clobbering a concurrent edit.
  const written = await putFeedRecord(agent, publisherDid, rkey, record, existing.cid)
  refreshRestorePair(rkey, written, record, avatar)

  console.log('\nDone. The feed now points at this feed generator.')
  console.log(
    `Check: https://public.api.bsky.app/xrpc/app.bsky.feed.getFeedGenerator?feed=at://${publisherDid}/app.bsky.feed.generator/${rkey}`,
  )
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
