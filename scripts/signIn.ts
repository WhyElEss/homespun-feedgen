import readline from 'node:readline/promises'
import { stdin, stdout } from 'node:process'
import { Writable } from 'node:stream'
import { AtpAgent } from '@atproto/api'
import { newAgent } from '../src/adminPds'

// The sign-in every record-writing script starts with: a handle, a password
// that is not shown as it is typed, and the emailed code if the account asks
// for one. Nothing is stored.
export type Session = {
  agent: AtpAgent
  ask: (question: string) => Promise<string>
  close: () => void
}

export const signIn = async (passwordPrompt = 'App password: '): Promise<Session> => {
  // readline echoes what is typed by writing it to its output, so what goes to
  // the terminal goes through here and is dropped while a password is entered.
  let muted = false
  const out = new Writable({
    write: (chunk, encoding, done) => {
      if (!muted) stdout.write(chunk, encoding as BufferEncoding)
      done()
    },
  })
  const rl = readline.createInterface({ input: stdin, output: out, terminal: !!stdin.isTTY })
  const ask = (question: string) => rl.question(question)

  const handle = (await ask('Bluesky handle: ')).trim()
  const answer = ask(passwordPrompt)
  muted = true
  const password = await answer
  muted = false
  stdout.write('\n')

  const agent = newAgent()
  try {
    await agent.login({ identifier: handle, password })
  } catch (err: any) {
    if (err?.error !== 'AuthFactorTokenRequired') {
      rl.close()
      throw err
    }
    const token = (await ask('Email 2FA: sign-in code from the email: ')).trim()
    await agent.login({ identifier: handle, password, authFactorToken: token })
  }
  return { agent, ask, close: () => rl.close() }
}
