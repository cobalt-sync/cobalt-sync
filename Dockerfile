ARG NODE_IMAGE=node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
FROM ${NODE_IMAGE} AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-fund --no-audit

FROM ${NODE_IMAGE}
WORKDIR /app
ENV NODE_ENV=production CONTAINER=1
COPY --from=dependencies /app/node_modules ./node_modules
COPY LICENSE ./shared/LICENSE
COPY server/ ./server/
COPY shared/wire.mjs shared/crypto.mjs shared/pairing.mjs shared/product.mjs shared/rotation.mjs shared/scan.mjs shared/recovery.mjs ./shared/
COPY shared/paired-enrollment.mjs shared/activation-identity.mjs shared/files.mjs shared/current-pack.mjs shared/current-socket.mjs shared/current-wire.mjs shared/migration-wire.mjs ./shared/
# `docker exec cobalt-sync cobalt-sync setup|login|status`
RUN ln -s /app/server/cli.mjs /usr/local/bin/cobalt-sync \
  && mkdir /data && chown node:node /data
# Default to the image user; compose or Unraid may override with --user.
USER node
EXPOSE 8787
HEALTHCHECK --interval=10s --timeout=3s --retries=3 CMD ["node","-e","fetch('http://127.0.0.1:8787/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node","server/main.mjs"]
