FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS base

FROM base AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-fund --no-audit

FROM base
WORKDIR /app
ENV NODE_ENV=production CONTAINER=1
COPY --from=dependencies /app/node_modules ./node_modules
# The checked .dockerignore lists every runtime source file individually.
COPY server/ ./server/
COPY shared/ ./shared/
COPY LICENSE ./shared/LICENSE
RUN node --input-type=module -e 'await import("./server/paired-host.mjs"); await import("./server/paired-backup.mjs")' \
  && test -s ./server/LICENSE && test -s ./shared/LICENSE && test -s ./server/snapshot-backup-worker.mjs \
  && mkdir /data && chown node:node /data
USER node
EXPOSE 8787
HEALTHCHECK --interval=10s --timeout=3s --retries=3 CMD ["node","-e","fetch('http://127.0.0.1:8787/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node","server/main.mjs"]
