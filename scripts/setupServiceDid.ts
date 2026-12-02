import dotenv from 'dotenv'
import { request } from '../src/http'
import { signIn } from './signIn'

const run = async () => {
  dotenv.config()
  const hostname = process.env.FEEDGEN_HOSTNAME
  if (!hostname) throw new Error('FEEDGEN_HOSTNAME is missing in .env')

  const { agent, ask, close } = await signIn('Account password (the MAIN password, NOT an app password): ')
  const did = agent.session?.did
  if (!did || !did.startsWith('did:plc:')) {
    throw new Error(`Expected a did:plc account, got: ${did}`)
  }
  console.log(`Logged in as ${did}`)

  const res = await request(`https://plc.directory/${did}/data`)
  if (!res.ok) throw new Error(`plc.directory error: HTTP ${res.status}`)
  const data = (await res.json()) as {
    services: Record<string, { type: string; endpoint: string }>
  }
  console.log('Current services:', Object.keys(data.services).join(', '))

  await agent.com.atproto.identity.requestPlcOperationSignature()
  const token = await ask('Confirmation code from the second email: ')
  close()

  const services = {
    ...data.services,
    bsky_fg: {
      type: 'BskyFeedGenerator',
      endpoint: `https://${hostname}`,
    },
  }

  const signed = await agent.com.atproto.identity.signPlcOperation({
    token: token.trim(),
    services,
  })
  await agent.com.atproto.identity.submitPlcOperation({
    operation: signed.data.operation,
  })

  console.log('Done. Verify the DID document:')
  console.log(`  https://plc.directory/${did}`)
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
