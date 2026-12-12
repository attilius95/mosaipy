# Pinned by digest; move to the latest 24.x patch regularly.
FROM node:24.23.0-alpine@sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54
WORKDIR /app
COPY package.json package-lock.json ./
# esbuild: compiles the mini apps written by MCP clients (src/compile.mjs).
RUN npm ci --omit=dev --no-audit --no-fund
COPY src ./src
COPY static ./static
COPY starters ./starters
# Mount the data volume at /data (database, mini app bundles, APKs). Set MOSAIPY_BASE to your
# public address, and MOSAIPY_BEHIND_PROXY=1 when a reverse proxy is in front (see the README).
ENV NODE_ENV=production MOSAIPY_DATA=/data PORT=8090
# Only the data is the server's: its own code stays root's, so a bug that writes files can't
# change it.
RUN mkdir -p /data && chown -R node:node /data
USER node
EXPOSE 8090
CMD ["node", "--disable-warning=ExperimentalWarning", "src/server.mjs"]
