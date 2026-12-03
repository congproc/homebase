FROM node:22-alpine

WORKDIR /app

# Zero npm runtime dependencies — only the built frontend and ESM server modules.
COPY package.json ./
COPY server ./server
COPY dist ./dist

RUN mkdir -p /data /run/homebase \
  && chown -R node:node /app /data /run/homebase \
  && chmod 0700 /data /run/homebase

USER node

ENV NODE_ENV=production \
    HOMEBASE_PORT=8788 \
    HOMEBASE_STATE_DIR=/data \
    HOMEBASE_TRUENAS_CONFIG=/data/config.json \
    HOMEBASE_SERVE_SOCKET=/run/homebase/serve.sock

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.HOMEBASE_PORT || 8788) + '/api/v1/identity').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server/truenas-bridge.mjs"]
