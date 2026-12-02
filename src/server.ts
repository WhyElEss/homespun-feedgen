import http from 'http'
import events from 'events'
import path from 'path'
import express from 'express'
import { createServer } from './lexicon'
import feedGeneration from './methods/feed-generation'
import describeGenerator from './methods/describe-generator'
import { createDb, Database, migrateToLatest } from './db'
import { JetstreamSubscription } from './subscription'
import { LabelSubscription, labelCounts } from './labels'
import { AppContext, Config } from './config'
import wellKnown from './well-known'
import { iconRoutes } from './icons'
import { watchFilters } from './filter'
import { buildAlgos } from './algos'
import { createAdminRouter, startAdminServer } from './admin'
import { createAdminAuth, looksLikeHash } from './adminAuth'
import { looksLikeSecret, totpConfig } from './adminTotp'
import { collectStatus } from './adminStatus'
import { collectActivity } from './adminActivity'
import { measureCandidate, probePattern } from './adminLab'
import { deletePost, inspectPost } from './adminDelete'
import { explainPost } from './adminWhyNot'

// The admin UI on the PUBLIC app. Off unless FEEDGEN_ADMIN_UI=on, because this
// app is what the Cloudflare tunnel points at — an install that does not ask
// for it must not get it. Two consequences worth stating plainly:
//
//   * a missing or malformed password hash is a startup ERROR, not a warning.
//     The alternative is an unauthenticated admin surface on a public hostname,
//     and refusing to start is the only failure mode that cannot be missed;
//   * a standby box must leave FEEDGEN_ADMIN_UI unset. It runs the same image
//     from the same tree and is reachable on its own hostname, so a copied .env
//     is all it takes to publish a second login page — see FAILOVER.md.
const mountAdminUi = (
  app: express.Application,
  ctx: AppContext,
  startedAt: number,
): void => {
  if ((process.env.FEEDGEN_ADMIN_UI ?? '').toLowerCase() !== 'on') return

  const passwordHash = process.env.FEEDGEN_ADMIN_PASSWORD_HASH ?? ''
  if (!passwordHash) {
    throw new Error(
      'FEEDGEN_ADMIN_UI=on but FEEDGEN_ADMIN_PASSWORD_HASH is not set — ' +
        'run `yarn adminPassword` and put the result in .env. Refusing to ' +
        'serve an admin UI with no password.',
    )
  }
  if (!looksLikeHash(passwordHash)) {
    throw new Error(
      'FEEDGEN_ADMIN_PASSWORD_HASH is not a scrypt hash produced by ' +
        '`yarn adminPassword` (expected scrypt$N$r$p$salt$key). Refusing to ' +
        'start with a password nobody could match.',
    )
  }

  const user = process.env.FEEDGEN_ADMIN_USER || 'admin'
  // Optional second factor. A malformed secret is a startup error for the same
  // reason a malformed password hash is: silently running with 2FA disabled
  // when it was meant to be on is the failure nobody notices.
  // Only the .env form is validated at startup; a secret enrolled through the
  // UI is validated when it is written, and a file that goes bad later refuses
  // logins with an instruction rather than dropping to one factor.
  const totpSecret = process.env.FEEDGEN_ADMIN_TOTP_SECRET || undefined
  if (totpSecret && !looksLikeSecret(totpSecret)) {
    throw new Error(
      'FEEDGEN_ADMIN_TOTP_SECRET is not a usable base32 secret (at least 16 ' +
        'bytes once decoded). Run `yarn adminTotp` to make one. Refusing to ' +
        'start rather than quietly serving the UI without the second factor ' +
        'you asked for.',
    )
  }

  // Gates PUT /admin/filters, and defaults to readonly. A standby must stay
  // readonly: its config is replaced by the primary every 10 minutes, so an
  // edit there is not merely risky, it is a change that quietly disappears.
  const writable = (process.env.FEEDGEN_ADMIN_MODE ?? 'readonly').toLowerCase() === 'rw'

  // Sessions sit next to the TOTP secret in data/, the one directory the
  // container can write. Binding them to a .env secret means changing it (which
  // takes a restart anyway) signs everyone out, the same as a new password.
  const adminAuth = createAdminAuth({
    passwordHash,
    user,
    totp: totpConfig,
    sessionStore: path.join(process.env.FEEDGEN_DATA_DIR ?? '/data', 'admin-sessions.json'),
    sessionBinding: totpSecret ?? '',
  })

  app.use(
    '/admin',
    createAdminRouter({
      auth: adminAuth,
      page: true,
      writable,
      status: () => collectStatus(ctx.db, ctx.cfg, startedAt, writable),
      activity: () => collectActivity(ctx.db),
      labels: (feed) => labelCounts(ctx.db, feed),
      lab: (feed, filters, refresh) =>
        measureCandidate(ctx.db, feed, filters, { refresh }),
      whyNot: (input) => explainPost(ctx.db, input),
      probe: (feed, p: any) =>
        probePattern(ctx.db, feed, { pattern: p.pattern, flags: p.flags, target: p.target }),
      inspectPost: (feed, input) => inspectPost(ctx.db, feed, input),
      deletePost: (feed, input) => deletePost(ctx.db, feed, input),
      identity: {
        publisherDid: ctx.cfg.publisherDid,
        serviceDid: ctx.cfg.serviceDid,
        hostname: ctx.cfg.hostname,
        subscriptionEndpoint: ctx.cfg.subscriptionEndpoint,
      },
    }),
  )
  console.log(
    `admin: UI mounted at /admin on the public app (${
      writable ? 'rw' : 'read-only'
    }, user "${user}", ${totpConfig().secret ? 'password + TOTP' : 'password only'})`,
  )
}

export class FeedGenerator {
  public app: express.Application
  public server?: http.Server
  public adminServer?: http.Server
  public db: Database
  public firehose: JetstreamSubscription
  public labels: LabelSubscription
  public cfg: Config

  constructor(
    app: express.Application,
    db: Database,
    firehose: JetstreamSubscription,
    cfg: Config,
  ) {
    this.app = app
    this.db = db
    this.firehose = firehose
    this.labels = new LabelSubscription(db)
    this.cfg = cfg
  }

  static create(cfg: Config) {
    const app = express()
    const db = createDb(cfg.sqliteLocation)

    // Filters define which feeds exist, so they must be loaded before the
    // routing table is built. Throws on a broken config — failing loudly at
    // startup beats serving an empty feed.
    watchFilters()
    const algos = buildAlgos()

    const firehose = new JetstreamSubscription(db, cfg.subscriptionEndpoint)

    const server = createServer({
      validateResponse: true,
      payload: {
        jsonLimit: 100 * 1024, // 100kb
        textLimit: 100 * 1024, // 100kb
        blobLimit: 5 * 1024 * 1024, // 5mb
      },
    })
    const ctx: AppContext = {
      db,
      cfg,
      algos,
    }
    feedGeneration(server, ctx)
    describeGenerator(server, ctx)
    app.use(server.xrpc.router)
    app.use(wellKnown(ctx))
    app.use(iconRoutes())
    mountAdminUi(app, ctx, Date.now())

    return new FeedGenerator(app, db, firehose, cfg)
  }

  async start(): Promise<http.Server> {
    await migrateToLatest(this.db)
    // Anything that stops ingest from starting at all ends the process: a
    // container restarts, a service that serves and never ingests just ages.
    this.firehose.run(this.cfg.subscriptionReconnectDelay).catch((err) => {
      console.error('jetstream: could not start', err)
      process.exit(1)
    })
    // Moderator labels for the feeds that hide them. Its own connection, its
    // own cursor: a stalled labeler must never hold up the posts themselves.
    this.labels.run(this.cfg.subscriptionReconnectDelay).catch((err) =>
      console.error('labels: could not start', err),
    )
    this.server = this.app.listen(this.cfg.port, this.cfg.listenhost)
    await events.once(this.server, 'listening')
    // Separate listener, off unless FEEDGEN_ADMIN_PORT is set. Never routed
    // through the tunnel — see src/admin.ts.
    this.adminServer = await startAdminServer()
    return this.server
  }

  // What a restart should lose: nothing. The cursor is otherwise up to ten
  // seconds old, and a post arriving mid-write could be cut off.
  async stop(): Promise<void> {
    this.firehose.stop()
    this.labels.stop()
    for (const s of [this.server, this.adminServer]) {
      s?.close()
      s?.closeAllConnections()
    }
    await this.firehose.saveCursor()
    await this.labels.saveCursor()
    await this.db.destroy()
  }
}

export default FeedGenerator
