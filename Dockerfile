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

FROM node:24-bookworm-slim
# The Gateway always listens on 127.0.0.1, also inside the container: publishing a port is not
# supported before phase 2 identity (see README). Use the image for isolated local runs only.
WORKDIR /app
ENV NODE_ENV=development
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/portal-dist ./portal-dist
COPY config/gateway.example.json ./config/gateway.example.json
COPY config/prices.json ./config/prices.json
COPY config/model-catalog.json ./config/model-catalog.json
# The Gateway keeps its ledger, locks and settings in .local; /app itself stays root-owned.
RUN mkdir -p .local && chown node:node .local
USER node
CMD ["node", "dist/src/main.js"]
