// Deletes the posts named on stdin, one "<feed>\t<at-uri>" a line, from the
// database of a running service. The receiving half of sync-standby.sh; run by
// accept-standby.sh inside the container:
//
//   docker compose exec -T bsky-feedgen node scripts/applyDeletes.js < list
//
// The same list arrives again and again until it ages out, so a line that is
// not stored is the normal case. Says "unchanged" or "deleted <n>".
const fs = require('node:fs')
const path = require('node:path')
const Database = require('better-sqlite3')

const file = process.env.FEEDGEN_SQLITE_LOCATION || '/data/db.sqlite'
const wanted = fs.readFileSync(0, 'utf8').split('\n').filter(Boolean).map((l) => l.split('\t'))

const db = new Database(file, { fileMustExist: true })
const find = db.prepare('select uri, feed, indexedAt from post where feed = ? and uri = ?')
const rows = wanted.map(([feed, uri]) => find.get(feed, uri)).filter(Boolean)

if (!rows.length) {
  console.log('unchanged')
} else {
  // The dump every other removal leaves, so the Activity tab can show this one.
  // A name that is taken belongs to a sweep in the same second: take the next.
  const dump = rows.map((r) => ({ ...r, handle: '', text: '', why: 'deleted by hand' }))
  for (let at = Date.now(); ; at += 1000) {
    const stamp = new Date(at).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
    try {
      fs.writeFileSync(path.join(path.dirname(file), `purged-${stamp}.json`), JSON.stringify(dump, null, 2), { flag: 'wx' })
      break
    } catch (err) {
      if (err.code !== 'EEXIST') throw err
    }
  }
  const del = db.prepare('delete from post where feed = ? and uri = ?')
  db.transaction(() => rows.forEach((r) => del.run(r.feed, r.uri)))()
  console.log(`deleted ${rows.length}`)
}
db.close()
