# Build the GSE sidecar used by docker-compose.yml (context: story/gse).
FROM node:24-bookworm-slim AS build
WORKDIR /app
RUN npm install -g pnpm@12.25.1
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
RUN pnpm install --frozen-lockfile
COPY src ./src
RUN pnpm run build && pnpm prune --prod

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
EXPOSE 8787
ENTRYPOINT ["node", "dist/cli.js", "serve"]
CMD ["--pack", "/packs/arkanor", "--db", "/data/arkanor.sqlite", "--port", "8787"]
