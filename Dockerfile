FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY ui/package.json ./ui/package.json
RUN corepack enable && pnpm install --frozen-lockfile --filter mcp-project-memory
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build

FROM node:22-bookworm-slim AS prod-deps
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY ui/package.json ./ui/package.json
RUN corepack enable && CI=true pnpm install --frozen-lockfile --prod --filter mcp-project-memory

FROM node:22-bookworm-slim
LABEL io.modelcontextprotocol.server.name="io.github.artbelikov/mcp-project-memory"
ENV NODE_ENV=production DATA_DIR=/data
WORKDIR /app
COPY LICENSE ./LICENSE
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/dist ./dist
COPY --from=prod-deps /app/node_modules ./node_modules
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
ENTRYPOINT ["node", "dist/index.js"]
