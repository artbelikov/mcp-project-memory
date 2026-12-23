FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY ui/package.json ./ui/package.json
RUN corepack enable && pnpm install --frozen-lockfile --filter mcp-project-memory
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build
RUN CI=true pnpm prune --prod

FROM node:22-bookworm-slim
ENV NODE_ENV=production DATA_DIR=/data
WORKDIR /app
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/dist ./dist
COPY --from=build /app/node_modules ./node_modules
VOLUME ["/data"]
ENTRYPOINT ["node", "dist/index.js"]
