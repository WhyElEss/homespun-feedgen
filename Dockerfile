# Two stages: one to build, one to run.
#
# The build stage is the full node image, because installing dependencies may
# need a compiler. The service never does: what it runs is plain JavaScript and
# one native module (better-sqlite3) that is already built by then. So the image
# that ships is node:*-slim with the results copied in — not the 650 MB of
# compilers, nor the yarn cache (120 MB) and node-gyp headers (67 MB) that the
# install leaves behind, all of which used to ship.
#
# Node 26, the active LTS (Node 22 ends 2027-04-30). better-sqlite3 13 carries
# its prebuilt binaries inside the package (N-API), which is what lets the run
# stage do without a compiler; 11.x did not build on Node 26 at all. Rebuild
# with --pull to pick up base fixes; both stages name the same Node.
FROM node:26 AS build

WORKDIR /app

# node:26 ships without yarn; pinned to the version packageManager names.
RUN npm install -g yarn@1.22.22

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

# Compiled once here instead of by ts-node on every start. Measured under load
# on the Pi: about 240 MiB resident instead of about 560.
RUN yarn -s build


FROM node:26-slim

WORKDIR /app

# The tools (purgePosts, whyNot, …) are run as `docker compose run bsky-feedgen yarn
# <name>`, through ts-node, so yarn and the dev dependencies stay. The service
# itself needs neither.
RUN npm install -g yarn@1.22.22 && npm cache clean --force

COPY --from=build /app /app

EXPOSE 3000

ENV NODE_ENV=production

# uid 1000. What it writes is ./data, which has to belong to that uid on the
# host — the service says so and stops if it does not.
USER node

HEALTHCHECK --interval=60s --timeout=10s --start-period=90s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.FEEDGEN_PORT || 3000) + '/xrpc/app.bsky.feed.describeFeedGenerator', { signal: AbortSignal.timeout(8000) }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

# node itself, not yarn: yarn as process 1 does not pass the stop signal on, so
# every stop waited out Docker's ten seconds and ended in a kill.
CMD ["node", "dist/index.js"]
