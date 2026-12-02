import fs from 'node:fs'
import path from 'node:path'
import http from 'http'
import express from 'express'
import { validateFilters, writeFilters } from './filter'
import { AdminAuth } from './adminAuth'
import { StatusSnapshot, shortDigest } from './adminStatus'
import { ActivitySnapshot } from './adminActivity'
import { ADMIN_PAGE } from './adminPage'
import { resolvePostRef, resolveListRef } from './adminResolve'
import { proveTerminates } from './adminLab'
import { probeInstances } from './adminJetstream'
import {
  generateSecret,
  otpauthUri,
  verifyTotp,
  totpConfig,
  storeSecret,
  clearSecret,
  storeLocation,
} from './adminTotp'
import { qrDataUri } from './adminQr'
import {
  login,
  getFeedRecord,
  fetchBlob,
  updateFeedRecord,
  createFeedRecord,
  decodeImage,
  blobLink,
  RKEY_RE,
  checkIdentity,
} from './adminPds'

// The admin surface: a config side channel, a status view, and the UI that
// renders them.
//
// It exists in two shapes, and the difference between them is the whole
// security story:
//
//   * createAdminApp() — a SEPARATE listener, no authentication, off unless
//     FEEDGEN_ADMIN_PORT is set, bound to 127.0.0.1. Reach it over an SSH
//     tunnel. This is what shipped first and what tooling on the box uses.
//   * createAdminRouter({ auth, status, page }) — the same routes with every
//     data route behind a password, for mounting on the public app. server.ts
//     refuses to mount it there without `auth`.
//
// GET /filters serves the real patterns, so it is no less sensitive than a
// write endpoint would be: the filters of these feeds are private on purpose.
// Everything except the page itself and the login route is guarded.
//
//   GET  /                     the UI (unauthenticated: it IS the login form)
//   POST /api/login            password -> session cookie
//   POST /api/logout           drop the session
//   GET  /api/status           what this box is doing        [guarded]
//   GET  /filters              the config as it is on disk   [guarded]
//   POST /filters/validate     is this candidate loadable?   [guarded]
//
//   PUT  /filters              save it                      [guarded, rw box only]
//
// The rest — the record editor, the wizard, the lab, whyNot, the post delete —
// is below, each behind the same guard, and everything that writes also behind
// `writable`.

// Read per request, never captured at module load: an import is evaluated
// before anything that sets the variable afterwards, which silently pinned this
// to the default and made the endpoint serve a different file than the caller
// meant. Same trap as PDS_URL in the avatar script.
const filtersPath = () => process.env.FEEDGEN_FILTERS_PATH ?? '/data/filters.json'

export type AdminRouterOptions = {
  // When present, every data route requires a session and the login routes are
  // mounted. When absent the routes are open — only ever do that on loopback.
  auth?: AdminAuth
  // When present, GET /api/status is served from it.
  status?: () => Promise<StatusSnapshot>
  // When present, GET /activity is served from it. Deliberately NOT folded into
  // status: this one reads the purge dumps off the disk, and a directory that
  // is slow, huge or holding one half-written file must not be able to take the
  // page that reports the service is healthy down with it.
  activity?: () => Promise<ActivitySnapshot>
  // When present, GET /labels?feed= is served from it: how many of that feed's
  // stored posts carry each moderation label, for the control that hides them.
  labels?: (feed: string) => Promise<unknown>
  // Serve the HTML page at the mount root.
  page?: boolean
  // Enables PUT /filters. False on a standby: its config is overwritten by the
  // primary every 10 minutes, so an edit there is not a risk, it is a lie.
  writable?: boolean
  // When present, POST /lab/measure is served from it.
  lab?: (feed: string, filters: unknown, refresh: boolean) => Promise<unknown>
  // When present, POST /whynot is served from it.
  whyNot?: (input: string) => Promise<unknown>
  // When present, POST /lab/probe is served from it.
  probe?: (feed: string, probe: unknown) => Promise<unknown>
  // When present, POST /post/inspect and POST /post/delete are served from
  // them. Both take the FEED the page has open — every control there is scoped
  // to the picker — and both are gated on `writable`: the inspection exists
  // only to be the step before the delete, and offering it where the delete is
  // refused would be a dead end with an encouraging button on it.
  inspectPost?: (feed: string, input: string) => Promise<unknown>
  deletePost?: (feed: string, input: string) => Promise<unknown>
  // Whose repository the feed records live in, and which service they point at.
  // Without it the record-editing routes are not mounted at all.
  identity?: {
    publisherDid: string
    serviceDid: string
    hostname: string
    subscriptionEndpoint: string
  }
}

// Kept next to the config, so a restore of data/ carries the history with it.
const BACKUP_DIR = 'filters-backups'
const KEEP_BACKUPS = 50

// The service can hot-reload a broken-in-spirit config in ~10 s and auto-purge
// can act on it within 5 minutes, so the previous file is the realistic undo.
// writeFilters() is atomic but keeps no history of its own.
const backupCurrent = (file: string, stamp: string): string | null => {
  if (!fs.existsSync(file)) return null
  const dir = path.join(path.dirname(file), BACKUP_DIR)
  fs.mkdirSync(dir, { recursive: true })
  const dest = path.join(dir, `filters.json.${stamp}`)
  fs.copyFileSync(file, dest)
  const kept = fs
    .readdirSync(dir)
    .filter((f) => f.startsWith('filters.json.'))
    .sort()
  for (const old of kept.slice(0, Math.max(0, kept.length - KEEP_BACKUPS))) {
    fs.rmSync(path.join(dir, old), { force: true })
  }
  return dest
}

// The page loads no external resource of any kind, so the policy can say so.
// Without frame-ancestors a login form is clickjackable; without form-action an
// injected form could still post the password somewhere else.
const securityHeaders: express.RequestHandler = (_req, res, next) => {
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; " +
      "connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; " +
      "frame-ancestors 'none'",
  )
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Cache-Control', 'no-store')
  next()
}

export const createAdminRouter = (opts: AdminRouterOptions = {}): express.Router => {
  const router = express.Router()
  router.use(securityHeaders)
  // An avatar arrives base64 in the body and does not fit 1 MB. Those routes
  // bring their own parser, BEHIND the guard, so this one must leave them alone:
  // the first parser to see a body decides.
  const smallJson = express.json({ limit: '1mb' })
  router.use((req, res, next) =>
    req.method === 'POST' && /^\/(feeds|feed\/[^/]+\/record)\/?$/.test(req.path)
      ? next()
      : smallJson(req, res, next),
  )

  // A body that cannot be read must not fall through to express's HTML error
  // page: every client here speaks JSON and would report "unexpected token <".
  // Mounted again at the end, for the parsers that sit on single routes.
  const bodyErrors: express.ErrorRequestHandler = (err, _req, res, next) => {
    if (!err) return next()
    if (err.type === 'entity.too.large') {
      res.status(413).json({
        ok: false,
        error: `that is too large — the limit here is ${Math.round(err.limit / 1024 / 1024)} MB`,
      })
      return
    }
    res.status(400).json({ ok: false, error: 'malformed request body' })
  }
  router.use(bodyErrors)

  if (opts.page) {
    router.get('/', (_req, res) => {
      res.type('html').send(ADMIN_PAGE)
    })
  }

  // Login and logout must sit in front of the guard, or signing in would
  // require being signed in.
  if (opts.auth) {
    const auth = opts.auth
    router.use(auth.routes)
    // Unauthenticated on purpose: it says only whether a second factor is
    // required, which one login attempt would reveal anyway, and without it the
    // form has to either ask for a code that is not wanted or hide one that is.
    router.get('/api/login-meta', (_req, res) => {
      res.json({ ok: true, totpRequired: auth.totpRequired() })
    })
  }

  const guard: express.RequestHandler = opts.auth
    ? opts.auth.guard
    : (_req, _res, next) => next()

  // ── the feed RECORD: the name, description and avatar readers actually see.
  // These live on the PDS, not in filters.json, and every write here carries
  // its own credentials — nothing is stored. See src/adminPds.ts.
  if (opts.identity) {
    const { publisherDid, serviceDid, hostname, subscriptionEndpoint } = opts.identity
    const user = opts.auth ? opts.auth.user : 'admin'
    const auth = opts.auth
    const bigJson = express.json({ limit: '4mb' })

    const creds = (body: any) => {
      const handle = String(body?.handle ?? '').trim()
      const password = String(body?.password ?? '')
      if (!handle || !password) {
        throw new Error('a handle and an app password are needed for this change')
      }
      return { handle, password }
    }
    const requireWritable = (res: express.Response): boolean => {
      if (opts.writable) return true
      res.status(403).json({
        ok: false,
        error: 'this box is read-only — make record changes on the primary.',
      })
      return false
    }

    // Both read-only, both on demand: the status snapshot deliberately makes no
    // network calls, so a slow third party can never stall the page that is
    // supposed to tell you the service is healthy.
    // ── enrolling a second factor, from the UI
    //
    // Every route here is behind the guard: you must already be signed in to
    // add a factor, which is what makes this safe to expose at all — unlike
    // setting the FIRST factor, which would be an unprotected setup page.
    //
    // The candidate secret is held in memory until a code proves the
    // authenticator actually has it. Writing it before that is how people lock
    // themselves out of a box they only mistyped into.
    let pending: { secret: string; at: number } | null = null
    const PENDING_TTL_MS = 10 * 60 * 1000

    router.get('/totp/status', guard, (_req, res) => {
      const cfg = totpConfig()
      res.json({
        ok: true,
        enabled: !!cfg.secret || cfg.broken,
        broken: cfg.broken,
        source: cfg.source,
        // .env wins and this page cannot edit .env, so say so rather than
        // offering a disable button that would do nothing.
        managedHere: cfg.source !== 'env',
        file: storeLocation(),
      })
    })

    router.post('/totp/begin', guard, (_req, res) => {
      const cfg = totpConfig()
      if (cfg.source === 'env') {
        res.status(400).json({
          ok: false,
          error:
            'two-factor is configured in .env on this box. Change it there — ' +
            'this page cannot write .env.',
        })
        return
      }
      // Idempotent while a setup is alive. Regenerating on every press means
      // the secret someone just saved in their password manager is already
      // dead by the time they come back to type a code — which is exactly what
      // happened the first time this shipped.
      if (!pending || Date.now() - pending.at > PENDING_TTL_MS) {
        pending = { secret: generateSecret(), at: Date.now() }
      }
      const uri = otpauthUri(pending.secret, user, hostname)
      res.json({
        ok: true,
        secret: pending.secret,
        uri,
        qr: qrDataUri(uri),
        expiresInSec: Math.round(
          (PENDING_TTL_MS - (Date.now() - pending.at)) / 1000,
        ),
        note: 'Not enabled yet — enter a code from the app to confirm it works.',
      })
    })

    router.post('/totp/enable', guard, (req, res) => {
      const body: any = req.body ?? {}
      if (!pending || Date.now() - pending.at > PENDING_TTL_MS) {
        pending = null
        res.status(400).json({ ok: false, error: 'that setup expired — start again' })
        return
      }
      if (!verifyTotp(pending.secret, body.code).ok) {
        res.status(400).json({
          ok: false,
          error:
            'that code does not match. If the app shows a different number than ' +
            'expected, this machine and your phone disagree about the time.',
        })
        return
      }
      try {
        storeSecret(pending.secret, user)
      } catch (err: any) {
        res.status(500).json({ ok: false, error: String(err?.message ?? err) })
        return
      }
      pending = null
      // Every other session got in on the password alone. Leaving them open
      // would let a stolen one outlive the decision that the password is not
      // enough. This browser just proved a code, so it stays.
      const revoked = auth ? auth.revokeOthers(req) : 0
      console.log(`admin: two-factor enabled${revoked ? `, ${revoked} other session(s) signed out` : ''}`)
      res.json({
        ok: true,
        note:
          'Two-factor is on. It applies to the next sign-in' +
          (revoked ? ` — ${revoked} other signed-in browser(s) were signed out.` : '.'),
      })
    })

    // Turning it OFF asks for both factors again on purpose: a hijacked session
    // must not be able to quietly remove the thing protecting the account.
    router.post('/totp/disable', guard, async (req, res) => {
      const body: any = req.body ?? {}
      const cfg = totpConfig()
      if (cfg.source === 'env') {
        res.status(400).json({
          ok: false,
          error: 'configured in .env — remove it there and restart.',
        })
        return
      }
      if (!cfg.secret && !cfg.broken) {
        res.status(400).json({ ok: false, error: 'two-factor is not on' })
        return
      }
      // Without auth there is no password to re-check, and this route only
      // exists to guard an action that must not ride on a session alone.
      if (!auth) {
        res.status(400).json({ ok: false, error: 'no password is configured to check against' })
        return
      }
      // A broken secret cannot be proved against, and demanding a code from it
      // would make the file impossible to remove from here — which is exactly
      // when you most need to.
      const verdict = await auth.reauthenticate(
        req,
        { password: body.password, code: body.code },
        cfg.secret,
      )
      if (!verdict.ok) {
        if (verdict.retryAfterSec) res.set('Retry-After', String(verdict.retryAfterSec))
        res.status(verdict.status).json({ ok: false, error: verdict.error })
        return
      }
      clearSecret()
      console.warn('admin: two-factor DISABLED')
      res.json({ ok: true })
    })

    router.get('/identity', guard, async (_req, res) => {
      try {
        res.json({ ok: true, identity: await checkIdentity(serviceDid, hostname) })
      } catch (err: any) {
        res.status(400).json({ ok: false, error: String(err?.message ?? err) })
      }
    })

    router.post('/jetstream/probe', guard, async (_req, res) => {
      try {
        res.json({ ok: true, readings: await probeInstances(subscriptionEndpoint) })
      } catch (err: any) {
        res.status(400).json({ ok: false, error: String(err?.message ?? err) })
      }
    })

    router.get('/feed/:rkey/record', guard, async (req, res) => {
      try {
        const rec = await getFeedRecord(publisherDid, req.params.rkey)
        res.json({
          ok: true,
          record: {
            uri: rec.uri,
            cid: rec.cid,
            displayName: rec.value?.displayName ?? '',
            description: rec.value?.description ?? '',
            avatarCid: blobLink(rec.value?.avatar) ?? null,
            did: rec.value?.did ?? null,
            createdAt: rec.value?.createdAt ?? null,
          },
        })
      } catch (err: any) {
        res.status(404).json({ ok: false, error: String(err?.message ?? err) })
      }
    })

    // Proxied rather than linked: the page's CSP allows no external host, and
    // pointing an <img> at the CDN would tell it who is reading this page.
    router.get('/feed/:rkey/avatar', guard, async (req, res) => {
      try {
        const rec = await getFeedRecord(publisherDid, req.params.rkey)
        const cid = blobLink(rec.value?.avatar)
        if (!cid) {
          res.status(404).json({ ok: false, error: 'this feed has no avatar' })
          return
        }
        const bytes = await fetchBlob(publisherDid, cid)
        res.type(bytes[0] === 0x89 ? 'image/png' : 'image/jpeg').send(bytes)
      } catch (err: any) {
        res.status(404).json({ ok: false, error: String(err?.message ?? err) })
      }
    })

    router.post('/feed/:rkey/record', guard, bigJson, async (req, res) => {
      if (!requireWritable(res)) return
      const body: any = req.body ?? {}
      try {
        const { handle, password } = creds(body)
        const avatar = decodeImage(body.avatarBase64)
        const agent = await login(handle, password)
        const out = await updateFeedRecord(agent, publisherDid, req.params.rkey, {
          displayName: body.displayName,
          description: body.description,
          avatar,
        })
        console.log(`admin: feed record ${req.params.rkey} updated (${out.changed.join(', ')})`)
        res.json({ ok: true, ...out })
      } catch (err: any) {
        res.status(400).json({ ok: false, error: String(err?.message ?? err) })
      }
    })

    // The wizard. Publishing the record and adding the feed to the config are
    // one operation from the outside, but two writes underneath, so it says
    // exactly which of them happened when the second one fails.
    router.post('/feeds', guard, bigJson, async (req, res) => {
      if (!requireWritable(res)) return
      const body: any = req.body ?? {}
      const file = filtersPath()
      let published: { uri: string; cid: string } | null = null
      try {
        const { handle, password } = creds(body)
        const rkey = String(body.rkey ?? '').trim()
        if (!RKEY_RE.test(rkey)) throw new Error('that record key is not usable')

        const currentBuf = fs.readFileSync(file)
        const currentDigest = shortDigest(currentBuf)
        if (body.expectedDigest !== currentDigest) {
          throw new Error('the config changed since it was loaded — reload and try again')
        }
        const current = JSON.parse(currentBuf.toString('utf8'))
        if (current.feeds?.[rkey]) {
          throw new Error(`filters.json already has a feed called "${rkey}"`)
        }

        // Validate the whole candidate first: filter.ts refuses a feed with no
        // include pattern and no author DID, and finding that out AFTER
        // publishing a record would leave one behind for nothing.
        const candidate = JSON.parse(JSON.stringify(current))
        candidate.feeds[rkey] = body.feed
        validateFilters(candidate)
        await proveTerminates(candidate, current)

        const avatar = decodeImage(body.avatarBase64)
        const agent = await login(handle, password)
        published = await createFeedRecord(agent, publisherDid, serviceDid, rkey, {
          displayName: String(body.displayName ?? ''),
          description: body.description,
          avatar,
        })

        // Signing in and publishing took seconds, and the file may have been
        // edited meanwhile. Add the feed to what is there NOW: writing the copy
        // read at the start would undo that edit.
        const latestBuf = fs.readFileSync(file)
        const latest = JSON.parse(latestBuf.toString('utf8'))
        if (latest.feeds?.[rkey]) {
          throw new Error(`filters.json gained a feed called "${rkey}" meanwhile`)
        }
        latest.feeds[rkey] = body.feed
        validateFilters(latest)
        const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, 'Z')
        backupCurrent(file, stamp)
        writeFilters(latest, file)
        console.log(`admin: feed ${rkey} created — restart required to route it`)
        res.json({
          ok: true,
          rkey,
          uri: published.uri,
          // Only when the caller has seen everything the file now holds. If it
          // was edited meanwhile, the caller's copy is out of date and must not
          // be handed the digest that says otherwise.
          digest: shortDigest(latestBuf) === currentDigest ? shortDigest(fs.readFileSync(file)) : null,
          restartRequired: true,
          note:
            'The record is published and the config is written, but the feed is ' +
            'NOT being served yet: the routing table is built at startup. ' +
            'Restart the service, then check it answers.',
        })
      } catch (err: any) {
        res.status(400).json({
          ok: false,
          error: String(err?.message ?? err),
          // Which half happened matters: a published record with no config
          // entry is harmless but needs cleaning up, and the operator cannot
          // know that from a bare failure.
          published: published ? published.uri : null,
        })
      }
    })
  }

  if (opts.status) {
    const status = opts.status
    router.get('/api/status', guard, async (_req, res) => {
      try {
        res.json({ ok: true, status: await status() })
      } catch (err: any) {
        res.status(500).json({ ok: false, error: String(err?.message ?? err) })
      }
    })
  }

  // Not under /api/. Only status, login and logout live there, and a path that
  // guesses wrong 404s with HTML that the page then fails to parse as JSON.
  if (opts.activity) {
    const activity = opts.activity
    router.get('/activity', guard, async (_req, res) => {
      try {
        res.json({ ok: true, activity: await activity() })
      } catch (err: any) {
        res.status(500).json({ ok: false, error: String(err?.message ?? err) })
      }
    })
  }

  if (opts.labels) {
    const labels = opts.labels
    router.get('/labels', guard, async (req, res) => {
      const feed = String(req.query.feed ?? '').trim()
      if (!feed) {
        res.status(400).json({ ok: false, error: 'this page is out of date — reload it and try again.' })
        return
      }
      try {
        res.json({ ok: true, labels: await labels(feed) })
      } catch (err: any) {
        res.status(500).json({ ok: false, error: String(err?.message ?? err) })
      }
    })
  }

  router.get('/filters', guard, (_req, res) => {
    try {
      const buf = fs.readFileSync(filtersPath())
      res.json({
        ok: true,
        filters: JSON.parse(buf.toString('utf8')),
        // The client sends this back on save. It is how a second editor, a hand
        // edit over ssh, or the standby sync gets noticed instead of clobbered.
        digest: shortDigest(buf),
        writable: opts.writable === true,
      })
    } catch (err: any) {
      res.status(500).json({ ok: false, error: String(err?.message ?? err) })
    }
  })

  router.put('/filters', guard, async (req, res) => {
    if (!opts.writable) {
      res.status(403).json({
        ok: false,
        error:
          'this box is read-only: its config is maintained elsewhere and ' +
          'overwritten here on a schedule, so an edit would be silently undone. ' +
          'Edit it where it is authored.',
      })
      return
    }
    const body: any = req.body ?? {}
    const file = filtersPath()
    try {
      // Before the digest is compared: everything from there to the write has
      // to happen in one go, and this part takes time.
      validateFilters(body.filters)
      await proveTerminates(body.filters, JSON.parse(fs.readFileSync(file, 'utf8')))

      const currentBuf = fs.readFileSync(file)
      const currentDigest = shortDigest(currentBuf)
      if (body.expectedDigest !== currentDigest) {
        res.status(409).json({
          ok: false,
          error:
            'the config on disk changed since it was loaded — reload before ' +
            'saving, or your edit would drop whatever changed in between.',
          expected: body.expectedDigest ?? null,
          actual: currentDigest,
        })
        return
      }

      const compiled = validateFilters(body.filters)
      const current = JSON.parse(currentBuf.toString('utf8'))
      const before = Object.keys(current?.feeds ?? {}).sort().join(',')
      const after = [...compiled.keys()].sort().join(',')
      if (before !== after) {
        // buildAlgos() reads the config once, at startup, so a feed added here
        // would be configured but not routed, and one removed would still be
        // routed while matching nothing. filter.ts only warns about that in the
        // log — a UI should refuse rather than produce it.
        res.status(400).json({
          ok: false,
          error:
            'adding or removing a feed needs a service restart, because the ' +
            'routing table is built at startup. Edit the file on the box and ' +
            'restart instead.',
          before,
          after,
        })
        return
      }

      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, 'Z')
      const backup = backupCurrent(file, stamp)
      writeFilters(body.filters, file)
      const newDigest = shortDigest(fs.readFileSync(file))
      console.log(`admin: filters saved (digest ${currentDigest} -> ${newDigest})`)
      res.json({
        ok: true,
        digest: newDigest,
        backup,
        // Two different clocks, and putting the fast one first in a single
        // sentence got this read as "everything happens in 10 seconds". Split
        // by subject, and say outright that the sweep is on a clock rather
        // than triggered by this Save — that is the part people wait for.
        note:
          'The running service picks this up within ~10 seconds and applies it ' +
          'to arriving posts from then on. Posts ALREADY stored are swept ' +
          'separately by auto-purge, which runs every 5 minutes on the clock ' +
          '(:00, :05, :10 …) — saving does not trigger it.',
      })
    } catch (err: any) {
      res.status(400).json({ ok: false, error: String(err?.message ?? err) })
    }
  })

  // Paste a bsky.app link, get the at:// URI the config wants. Guarded like
  // everything else: it is a lookup against a third party made by this box.
  router.post('/resolve/post', guard, async (req, res) => {
    try {
      res.json({ ok: true, post: await resolvePostRef((req.body ?? {}).input) })
    } catch (err: any) {
      res.status(400).json({ ok: false, error: String(err?.message ?? err) })
    }
  })

  // The same for a moderation list. Worth its own route rather than a flag on
  // the one above: the shapes differ (post vs list rkey, text vs member count)
  // and a caller that guessed wrong would get a confusing error, not a hint.
  router.post('/resolve/list', guard, async (req, res) => {
    try {
      res.json({ ok: true, list: await resolveListRef((req.body ?? {}).input) })
    } catch (err: any) {
      res.status(400).json({ ok: false, error: String(err?.message ?? err) })
    }
  })

  if (opts.whyNot) {
    const whyNot = opts.whyNot
    router.post('/whynot', guard, async (req, res) => {
      try {
        res.json({ ok: true, result: await whyNot((req.body ?? {}).input) })
      } catch (err: any) {
        res.status(400).json({ ok: false, error: String(err?.message ?? err) })
      }
    })
  }

  if (opts.probe) {
    const probe = opts.probe
    router.post('/lab/probe', guard, async (req, res) => {
      const body: any = req.body ?? {}
      try {
        res.json({ ok: true, result: await probe(String(body.feed ?? ''), body) })
      } catch (err: any) {
        res.status(400).json({ ok: false, error: String(err?.message ?? err) })
      }
    })
  }

  // Remove one post from this box's feeds, with no filter involved. The
  // operator has looked at the post and decided; asking them to justify it to a
  // config file is what these two routes exist to skip.
  //
  // Both take the feed the page has open: these act on ONE feed's copy of a
  // post, like every other control on that page.
  //
  // TWO ROUTES, and the pair is the point. /post/inspect says what is at the
  // link and whether that feed holds it; /post/delete removes that one row. The page will not
  // enable its button until the first has answered, so the thing being deleted
  // has been on screen — which is more than a confirmation dialog can offer,
  // since a dialog asks before there is anything to look at.
  if (opts.inspectPost || opts.deletePost) {
    // Same rule as every other write: a standby's database is its own, so a
    // delete there would remove the post from the copy nobody is reading while
    // leaving it in the one they are.
    const postRoute = (
      path: string,
      run: (feed: string, input: string) => Promise<unknown>,
    ) =>
      router.post(path, guard, async (req, res) => {
        if (!opts.writable) {
          res.status(403).json({
            ok: false,
            error: 'this box is read-only — delete the post on the primary.',
          })
          return
        }
        const body: any = req.body ?? {}
        // Required, never defaulted: a delete that guessed which feed it was
        // for would be the one bug in here nobody could undo. The page always
        // sends the feed it has open, so the only way to arrive without one is
        // a browser tab left open across the deploy that added it — which is
        // what the message says, because "feed is required" told the operator
        // to go and find a field that does not exist.
        const feed = String(body.feed ?? '').trim()
        if (!feed) {
          res.status(400).json({
            ok: false,
            error: 'this page is out of date — reload it and try again.',
          })
          return
        }
        const input = String(body.input ?? '').trim()
        if (!input) {
          res.status(400).json({ ok: false, error: 'paste a post link first' })
          return
        }
        try {
          res.json({ ok: true, result: await run(feed, input) })
        } catch (err: any) {
          res.status(400).json({ ok: false, error: String(err?.message ?? err) })
        }
      })

    if (opts.inspectPost) postRoute('/post/inspect', opts.inspectPost)
    if (opts.deletePost) postRoute('/post/delete', opts.deletePost)
  }

  if (opts.lab) {
    const lab = opts.lab
    router.post('/lab/measure', guard, async (req, res) => {
      const body: any = req.body ?? {}
      if (typeof body.feed !== 'string' || !body.feed) {
        res.status(400).json({ ok: false, error: 'feed is required' })
        return
      }
      try {
        res.json({ ok: true, result: await lab(body.feed, body.filters, body.refresh === true) })
      } catch (err: any) {
        res.status(400).json({ ok: false, error: String(err?.message ?? err) })
      }
    })
  }

  // Compiling a candidate is cheap and side-effect free: compilePattern only
  // builds the RegExp, it never runs it, so a pathological pattern cannot burn
  // CPU here the way matching against it would.
  router.post('/filters/validate', guard, (req, res) => {
    try {
      const compiled = validateFilters(req.body)
      res.json({
        ok: true,
        feeds: [...compiled.values()].map((f) => ({
          key: f.key,
          displayName: f.displayName ?? null,
          includePatterns: f.include.length,
          excludePatterns: f.exclude.length,
          includeDids: f.includeDids.size,
          excludeListUri: f.excludeListUri ?? null,
          pinnedPost: f.pinnedPost ?? null,
          retention: f.retention,
        })),
      })
    } catch (err: any) {
      // The message already names the offending path, e.g.
      // feeds["abc"].includePatterns[2]: … — pass it through unchanged.
      res.status(400).json({ ok: false, error: String(err?.message ?? err) })
    }
  })

  router.use(bodyErrors)
  return router
}

export const createAdminApp = (): express.Application => {
  const app = express()
  app.use('/admin', createAdminRouter())
  return app
}

// Returns undefined when no admin port is configured, which is the default.
export const startAdminServer = async (): Promise<http.Server | undefined> => {
  const port = Number(process.env.FEEDGEN_ADMIN_PORT ?? '')
  if (!Number.isFinite(port) || port <= 0) return undefined
  const host = process.env.FEEDGEN_ADMIN_HOST ?? '127.0.0.1'

  const server = createAdminApp().listen(port, host)
  await new Promise((resolve) => server.once('listening', resolve))
  console.log(`admin: config API on http://${host}:${port} (not for public exposure)`)
  if (host !== '127.0.0.1' && host !== 'localhost') {
    console.warn(
      `admin: bound to ${host}, not loopback — make sure something in front of it ` +
        `requires authentication`,
    )
  }
  return server
}
