# syntax=docker/dockerfile:1

FROM oven/bun:1.3 AS builder

WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY index.html vite.config.ts tsconfig.json ./
COPY public ./public
COPY src ./src

RUN bun run build:client

FROM oven/bun:1.3

WORKDIR /app

RUN mkdir -p /data/storage && chown -R bun:bun /app /data

COPY --from=builder --chown=bun:bun /app/package.json ./
COPY --from=builder --chown=bun:bun /app/node_modules ./node_modules
COPY --from=builder --chown=bun:bun /app/dist ./dist
COPY --from=builder --chown=bun:bun /app/src/product-identity.ts ./src/product-identity.ts
COPY --from=builder --chown=bun:bun /app/src/runtime-policy.ts ./src/runtime-policy.ts
COPY --chown=bun:bun deploy/docker/server.ts ./deploy/docker/server.ts

ENV NODE_ENV=production \
    PORT=3000 \
    DATABASE_PATH=/data/yurumeet.db \
    STORAGE_PATH=/data/storage \
    ASSETS_PATH=/app/dist \
    MIGRATIONS_PATH=/app/node_modules/@takosjp/yurucommu-core/migrations \
    YURUCOMMU_ENABLE_LOCAL_DELIVERY_QUEUE=true

USER bun

EXPOSE 3000
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["bun", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || '3000') + '/readyz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["bun", "deploy/docker/server.ts"]
