# Node 22, not 20: Node 20 is end-of-life, so the node:20 tag no longer gets
# fixes. Node bundles its own root store, and 20's still trusts the eMudhra
# intermediates whose keys leaked in October 2026; 22.23.4 and the bookworm
# ca-certificates under it do not. Rebuild with --pull to pick up base fixes.
FROM node:22

WORKDIR /app

# Dependencies on their own layer, BEFORE the source. Two reasons:
#
#   - yarn install then re-runs only when package.json or yarn.lock actually
#     change, instead of on every edit to a source file. With `COPY . .` first,
#     any change at all invalidated the install layer.
#   - .dockerignore now keeps the host's node_modules out of the context, so
#     under the old ordering every rebuild would have been a full install from
#     the registry. This ordering makes the same change a speed-up instead.
COPY package.json yarn.lock ./
# Exactly what yarn.lock says, or no image at all.
RUN yarn install --frozen-lockfile

COPY . .

EXPOSE 3000

ENV NODE_ENV=production

# uid 1000. What it writes is ./data, which has to belong to that uid on the
# host — the service says so and stops if it does not.
USER node

HEALTHCHECK --interval=60s --timeout=10s --start-period=90s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.FEEDGEN_PORT || 3000) + '/xrpc/app.bsky.feed.describeFeedGenerator', { signal: AbortSignal.timeout(8000) }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

# node itself, not yarn: yarn as process 1 does not pass the stop signal on, so
# every stop waited out Docker's ten seconds and ended in a kill.
CMD ["node", "-r", "ts-node/register", "src/index.ts"]
