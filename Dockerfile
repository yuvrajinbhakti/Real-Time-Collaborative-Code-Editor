# The interview room as one image: the built page, and the server that serves it.
#
# In stages, so that what builds the page is not in what runs. The image that
# is shipped is the last stage: Node, the server's files, the built page and
# the packages `npm ci --omit=dev` installs. No compiler, no npm, no package
# manager for the system, and nothing that was only needed to get there.

# One exact release of Node and of Alpine, by name and by digest. `node:22`
# is whatever was pushed under that name most recently, so two builds of one
# commit could differ; this is the same bytes every time. The cost is that it
# does not update itself: move both the name and the digest together when a
# newer 22 is out (a Dependabot entry for `docker` would do it; there is none yet), since an image
# nobody rebuilds keeps the holes it was built with.
FROM node:22.24.0-alpine3.25@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS base
WORKDIR /app

# ---- The packages the server runs with.
# Installed apart from the build below, so that nothing the build needed is
# carried over by accident. No devDependencies; and once react-scripts and
# the page's own libraries are listed as devDependencies, not those either.
FROM base AS packages
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --legacy-peer-deps --no-audit --no-fund

# ---- The page.
FROM base AS build
# Room for webpack, here only. It used to be set for the whole image, where
# it told the running server it could fill two gigabytes whatever the host
# had, and a host with less stops a process that tries.
ENV NODE_OPTIONS=--max-old-space-size=2048
COPY package.json package-lock.json ./
# Everything, said outright: with NODE_ENV=production in the environment npm
# would leave the devDependencies out, and the build needs them.
RUN npm ci --include=dev --legacy-peer-deps --no-audit --no-fund
# The whole tree, less what .dockerignore names. Listing paths one by one is
# what broke this image twice: first a new top-level module (ot-rooms.js) was
# invisible because nobody added it here, then `COPY controllers/` failed the
# build outright because that directory does not exist. Both are the same
# mistake, a second, hand-maintained inventory of the repository that
# silently drifts from the repository. So a file added to the project is in
# the image without anyone remembering to say so.
COPY . .
# The same build CI runs. Afterwards this directory is what the last stage
# copies, so what only the build needed is taken out of it: the packages,
# and .env.production, which react-scripts has read by now and the server
# never reads.
RUN npm run build && \
    rm -rf node_modules .env.production

# ---- What runs.
FROM base AS runtime
ENV NODE_ENV=production \
    PORT=10000
# dumb-init, so that the server is not process 1 and is sent SIGTERM like
# any other program. Then out go the tools this image no longer has a use
# for: npm, npx, corepack and yarn, and apk itself, which has just done the
# one thing it was needed for. Its record of what is installed (/lib/apk/db)
# stays: that is what an image scanner reads to say which system packages
# are in here.
RUN apk add --no-cache dumb-init && \
    rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /opt/yarn-v* /usr/local/bin/yarn /usr/local/bin/yarnpkg \
           "$(command -v apk)" /var/cache/apk
COPY --from=packages /app/node_modules ./node_modules
COPY --from=build /app ./
# The user the Node image comes with, and not root. Everything above is
# root's and read by everybody, so the server can read its own code and
# cannot change it; it writes no file of its own (what it logs goes to
# standard output). There used to be a `chown -R` over /app here, which
# stored every file a second time in a layer of its own.
USER node

EXPOSE 10000

# On whichever port the server was told to listen on, not on the one above:
# a host that sets PORT would otherwise be asked about a port nobody is on.
HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
    CMD ["node", "-e", "require('http').get({ host: '127.0.0.1', port: process.env.PORT || 10000, path: '/health' }, (res) => process.exit(res.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"]

ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "server.js"]
