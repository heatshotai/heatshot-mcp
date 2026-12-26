FROM node:22-alpine AS builder

WORKDIR /app/mcp

RUN npm install --global --no-audit --no-fund pnpm@10.28.0

COPY mcp/package.json mcp/pnpm-lock.yaml ./
RUN pnpm install --ignore-workspace --frozen-lockfile

COPY mcp/tsconfig.json ./
COPY mcp/src ./src
COPY mcp/scripts/bundle-helpers.mjs ./scripts/bundle-helpers.mjs
COPY mcp/assets ./assets
RUN pnpm run build && pnpm prune --prod --ignore-workspace

FROM node:22-alpine AS runner

ENV NODE_ENV=production
WORKDIR /app/mcp

COPY --from=builder --chown=node:node /app/mcp/package.json ./package.json
COPY --from=builder --chown=node:node /app/mcp/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/mcp/dist ./dist

USER node

ENTRYPOINT ["node", "/app/mcp/dist/cli.js"]
