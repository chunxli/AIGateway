FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY vite.config.ts ./
COPY src ./src
COPY portal ./portal
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=development
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/portal-dist ./portal-dist
COPY config/gateway.example.json ./config/gateway.example.json
COPY config/prices.json ./config/prices.json
USER node
CMD ["node", "dist/src/main.js"]
