import dotenv from 'dotenv'
import fs from 'node:fs'
import { findFeedRecord, putFeedRecord, refreshRestorePair, sniffMime } from '../src/adminPds'
import { signIn } from './signIn'

// Recreates a feed record that was deleted — e.g. by SkyFeed, which deletes
// the live record both when you press "unpublish" AND when you remove the
// feed from its builder list.
//
// Writing to the SAME rkey restores the original AT-URI, so every saved-feed
// reference and every like reattaches (the AppView aggregates by URI).
//
// Everything in the backup comes back, createdAt included, except the two
// things that made it somebody else's: the record is recreated already pointing
// at OUR service, with no skyfeedBuilder, so there is no second write and
// SkyFeed cannot manage it again.
//
// Deleting a record also drops its avatar blob from the PDS, so the avatar is
// re-uploaded from a local copy.
//
// Usage: ts-node scripts/restoreFeed.ts <rkey>
//   expects /data/feed-record-backup-<rkey>.json
//   and    /data/feed-avatar-<rkey>.bin   (if the backup record had an avatar)

const run = async () => {
  dotenv.config()
  const rkey = process.argv[2]
  if (!rkey) {
    console.error('usage: restoreFeed.ts <rkey>')
    process.exit(2)
  }

  const serviceDid = process.env.FEEDGEN_SERVICE_DID
  const publisherDid = process.env.FEEDGEN_PUBLISHER_DID
  if (!serviceDid || !publisherDid) {
    throw new Error('FEEDGEN_SERVICE_DID / FEEDGEN_PUBLISHER_DID missing in .env')
  }

  const dir = process.env.FEEDGEN_DATA_DIR ?? '/data'
  const backupPath = `${dir}/feed-record-backup-${rkey}.json`
  const avatarPath = `${dir}/feed-avatar-${rkey}.bin`

  const backup = JSON.parse(fs.readFileSync(backupPath, 'utf8')) as {
    value: Record<string, any>
  }
  const v = backup.value
  const createdAt = v.createdAt
  if (typeof createdAt !== 'string') {
    throw new Error('backup has no createdAt — refusing to guess')
  }
  const wantsAvatar = !!v.avatar
  const avatarMime: string | undefined = v.avatar?.mimeType
  if (wantsAvatar && !fs.existsSync(avatarPath)) {
    throw new Error(
      `backup record has an avatar (${avatarMime}) but ${avatarPath} is missing — ` +
        `copy the blob there first, or the feed comes back without its picture`,
    )
  }

  console.log(`Restoring at://${publisherDid}/app.bsky.feed.generator/${rkey}`)
  console.log(`  displayName: ${v.displayName}`)
  console.log(`  createdAt:   ${createdAt} (from backup)`)
  console.log(`  service did: ${serviceDid} (ours — not SkyFeed)`)
  console.log(`  avatar:      ${wantsAvatar ? `${avatarPath} (${avatarMime})` : 'none'}`)

  const { agent, ask, close } = await signIn()

  // Refuse to clobber a record that came back on its own. Only the PDS saying
  // there is none counts: a failed read is not an empty place.
  if (await findFeedRecord(publisherDid, rkey, agent)) {
    close()
    throw new Error(`Record ${rkey} already exists — nothing to restore. Aborting.`)
  }

  const confirmed = await ask(`Type the rkey (${rkey}) to restore: `)
  close()
  if (confirmed.trim() !== rkey) {
    console.log('Aborted, nothing written.')
    return
  }

  const record: Record<string, any> = { ...v, $type: 'app.bsky.feed.generator', did: serviceDid }
  delete record.skyfeedBuilder
  delete record.avatar

  let bytes: Buffer | undefined
  if (wantsAvatar) {
    bytes = fs.readFileSync(avatarPath)
    const uploaded = await agent.com.atproto.repo.uploadBlob(bytes, { encoding: sniffMime(bytes) })
    record.avatar = uploaded.data.blob
    console.log(`Avatar re-uploaded (${bytes.length} bytes)`)
  }

  const written = await putFeedRecord(agent, publisherDid, rkey, record, null)
  refreshRestorePair(rkey, written, record, bytes)

  console.log('\nRestored, and already pointing at our feed generator.')
  console.log(
    `Check: https://public.api.bsky.app/xrpc/app.bsky.feed.getFeedGenerator?feed=at://${publisherDid}/app.bsky.feed.generator/${rkey}`,
  )
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
