FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY scripts/copy-sql.mjs ./scripts/copy-sql.mjs
COPY vite.config.ts ./
COPY src ./src
COPY portal ./portal
RUN npm run build && npm prune --omit=dev

# Shared runtime files; the application and /app stay root-owned and read-only for the node user.
FROM node:24-bookworm-slim AS runtime
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/portal-dist ./portal-dist
COPY config/prices.json ./config/prices.json

# Online Gateway for Azure Container Apps (docker build --target online .). Configuration comes
# from GATEWAY_CONFIG_JSON; identities are managed identities; nothing is written to the image.
FROM runtime AS online
ENV NODE_ENV=production PORT=8080
EXPOSE 8080
USER node
CMD ["node", "dist/src/online.js"]

# Local Gateway (default target). It always listens on 127.0.0.1, also inside the container:
# publishing its port is not supported (see README). Use this image for isolated local runs only.
FROM runtime AS local
ENV NODE_ENV=development
COPY config/gateway.example.json ./config/gateway.example.json
COPY config/model-catalog.json ./config/model-catalog.json
# The local Gateway keeps its ledger, locks and settings in .local.
RUN mkdir -p .local && chown node:node .local
USER node
CMD ["node", "dist/src/main.js"]
