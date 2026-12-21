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
COPY shared/scan.mjs shared/crypto.mjs shared/product.mjs shared/wire.mjs shared/pairing.mjs shared/files.mjs shared/current-wire.mjs shared/activation-identity.mjs shared/paired-enrollment.mjs shared/current-socket.mjs shared/current-pack.mjs ./shared/
COPY server/core/factors.mjs server/core/shell.mjs server/core/error.mjs ./server/core/
COPY server/snapshot-dashboard.mjs server/snapshot-access.mjs server/snapshot-setup.mjs ./server/
COPY server/storage/current.mjs ./server/storage/
COPY server/snapshot-devices.mjs server/paired-recovery.mjs server/snapshot-vault.mjs server/current-relay.mjs server/paired-host.mjs server/filesystem.mjs server/main.mjs server/paired-backup.mjs server/snapshot-backup-worker.mjs ./server/
RUN node --input-type=module -e 'await import("./server/paired-host.mjs"); await import("./server/paired-backup.mjs")' \
  && mkdir /data && chown node:node /data
USER node
EXPOSE 8787
HEALTHCHECK --interval=10s --timeout=3s --retries=3 CMD ["node","-e","fetch('http://127.0.0.1:8787/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node","server/main.mjs"]
