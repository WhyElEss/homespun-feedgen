import dotenv from 'dotenv'
import inquirer from 'inquirer'
import { BlobRef, AppBskyFeedDefs } from '@atproto/api'
import fs from 'fs/promises'
import { findFeedRecord, newAgent, putFeedRecord } from '../src/adminPds'

const run = async () => {
  dotenv.config()

  if (!process.env.FEEDGEN_SERVICE_DID && !process.env.FEEDGEN_HOSTNAME) {
    throw new Error('Please provide a hostname in the .env file')
  }

  const answers = await inquirer
    .prompt([
      {
        type: 'input',
        name: 'handle',
        message: 'Enter your Bluesky handle:',
        required: true,
      },
      {
        type: 'password',
        name: 'password',
        message: 'Enter your Bluesky password (preferably an App Password):',
      },
      {
        type: 'input',
        name: 'service',
        message: 'Optionally, enter a custom PDS service to sign in with:',
        default: process.env.PDS_URL || 'https://bsky.social',
        required: false,
      },
      {
        type: 'input',
        name: 'recordName',
        message: 'Enter a short name or the record. This will be shown in the feed\'s URL:',
        required: true,
      },
      {
        type: 'input',
        name: 'displayName',
        message: 'Enter a display name for your feed:',
        required: true,
      },
      {
        type: 'input',
        name: 'description',
        message: 'Optionally, enter a brief description of your feed:',
        required: false,
      },
      {
        type: 'input',
        name: 'avatar',
        message: 'Optionally, enter a local path to an avatar that will be used for the feed:',
        required: false,
      },
      {
        type: 'confirm',
        name: 'videoOnly',
        message: 'Is this a video-only feed? If so, do you want to set the content mode to video? This will allow for an "immersive" video experience within the app.',
        default: false,
      }
    ])

  const { handle, password, recordName, displayName, description, avatar, service, videoOnly } = answers

  const feedGenDid =
    process.env.FEEDGEN_SERVICE_DID ?? `did:web:${process.env.FEEDGEN_HOSTNAME}`

  const agent = newAgent(service || undefined)
  await agent.login({ identifier: handle, password })
  const did = agent.session?.did
  if (!did) throw new Error('signed in, but the server did not say as whom')

  // A record is a live feed, with its likes hanging off its URI. Writing to a
  // key that is taken replaces it, so that is asked, never assumed.
  const existing = await findFeedRecord(did, recordName, agent)
  if (existing) {
    const { replace } = await inquirer.prompt([
      {
        type: 'confirm',
        name: 'replace',
        message: `A feed is already published as "${recordName}" (${existing.value?.displayName}). Replace it?`,
        default: false,
      },
    ])
    if (!replace) {
      console.log('Nothing was written.')
      return
    }
  }

  let avatarRef: BlobRef | undefined
  if (avatar) {
    let encoding: string
    if (avatar.endsWith('png')) {
      encoding = 'image/png'
    } else if (avatar.endsWith('jpg') || avatar.endsWith('jpeg')) {
      encoding = 'image/jpeg'
    } else {
      throw new Error('expected png or jpeg')
    }
    const img = await fs.readFile(avatar)
    const blobRes = await agent.com.atproto.repo.uploadBlob(img, {
      encoding,
    })
    avatarRef = blobRes.data.blob
  }

  await putFeedRecord(
    agent,
    did,
    recordName,
    {
      did: feedGenDid,
      displayName: displayName,
      description: description,
      avatar: avatarRef ?? existing?.value?.avatar,
      createdAt: existing?.value?.createdAt ?? new Date().toISOString(),
      contentMode: videoOnly ? AppBskyFeedDefs.CONTENTMODEVIDEO : AppBskyFeedDefs.CONTENTMODEUNSPECIFIED,
    },
    existing ? existing.cid : null,
  )

  console.log('All done 🎉')
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
