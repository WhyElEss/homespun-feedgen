// Diagnoses why given posts did (not) get into each feed.
// Usage: ts-node scripts/whyNot.ts <bsky.app post URL or at-uri> ...
//        ts-node scripts/whyNot.ts --feed <rkey> <url> ...   (one feed only)
//
// The answer is the admin page's own, from explainPost: the real filter
// pipeline against the live filters.json, the moderation lists and labels, and
// the database. This script deliberately holds no copy of any of it, so it
// cannot drift from what the service does.
import fs from 'node:fs'
import dotenv from 'dotenv'
import { createDb } from '../src/db'
import { explainPost } from '../src/adminWhyNot'
import { loadFiltersOnce } from '../src/filter'

const run = async () => {
  dotenv.config()
  const argv = process.argv.slice(2)
  let onlyFeed: string | undefined
  const flag = argv.indexOf('--feed')
  if (flag !== -1) {
    onlyFeed = argv[flag + 1]
    argv.splice(flag, 2)
  }
  if (argv.length === 0) {
    console.error('usage: whyNot.ts [--feed <rkey>] <post url or at-uri> ...')
    process.exit(2)
  }
  if (onlyFeed && !loadFiltersOnce().has(onlyFeed)) {
    throw new Error(`no such feed in filters.json: ${onlyFeed}`)
  }

  // Opening a file that is not there would create an empty one and answer "not
  // in DB" about everything.
  const location = process.env.FEEDGEN_SQLITE_LOCATION ?? '/data/db.sqlite'
  if (!fs.existsSync(location)) throw new Error(`no database at ${location}`)
  const db = createDb(location)

  for (const arg of argv) {
    console.log(`\n=== ${arg}`)
    let r: Awaited<ReturnType<typeof explainPost>>
    try {
      r = await explainPost(db, arg)
    } catch (err: any) {
      console.log(`  !! ${err?.message ?? err}`)
      process.exitCode = 1
      continue
    }
    console.log(`  uri:       ${r.uri}`)
    console.log(`  author:    ${r.handle} (${r.did})`)
    console.log(`  createdAt: ${r.createdAt}`)
    console.log(`  embed:     ${r.embed}`)
    console.log(`  text:      ${r.text.slice(0, 120)}`)
    if (r.alt) console.log(`  alt:       ${r.alt.slice(0, 120)}`)
    if (r.moderationLabels.length) console.log(`  labels:    ${r.moderationLabels.join(', ')}`)

    for (const f of r.feeds.filter((x) => !onlyFeed || x.key === onlyFeed)) {
      console.log(`\n  --- ${f.key} (${f.displayName ?? '?'})`)
      console.log(`      in DB:    ${f.stored ? 'YES — it IS in this feed' : 'no'}`)
      console.log(`      verdict:  ${f.wouldIndex ? 'MATCHES' : 'dropped'}`)
      if (f.reason) console.log(`      reason:   ${f.reason}`)
      if (f.includeMatch !== null) {
        console.log(`      include:  matched "${f.includeMatch}" on ${f.includeTarget}`)
      }
      if (f.hiddenByLabels.length) {
        console.log(`      hidden:   by this feed's labels: ${f.hiddenByLabels.join(', ')}`)
      }
      if (f.disagrees) {
        console.log(
          `      NOTE: DB and current filters disagree — the config likely ` +
            `changed after this post was seen, or retention pruned it.`,
        )
      }
    }
  }
  await db.destroy()
}

run().catch((e) => {
  console.error(e)
  process.exit(1)
})
