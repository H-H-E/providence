FROM node:22-slim AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml* pnpm-workspace.yaml* tsconfig.json ./
RUN pnpm install --frozen-lockfile || pnpm install
COPY src ./src
RUN pnpm run build

FROM node:22-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    GSE_HOST=0.0.0.0 \
    GSE_PORT=8787 \
    GSE_DB_PATH=/data/gse.sqlite \
    GSE_PACK_PATH=/packs/amber-vale-league
RUN groupadd --system gse && useradd --system --gid gse --create-home gse \
    && mkdir -p /data /packs && chown -R gse:gse /data /packs
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER gse
EXPOSE 8787
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.GSE_PORT||8787)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["sh", "-c", "node dist/cli.js serve --pack \"$GSE_PACK_PATH\" --host \"$GSE_HOST\" --port \"$GSE_PORT\" --db \"$GSE_DB_PATH\""]
