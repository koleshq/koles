# syntax=docker/dockerfile:1
# Koles: the web app is built, then served by the API server from one image.
# The server is TypeScript run by Node itself (built-in type stripping, no tsx or bundler in the image).
#
# linux/amd64 and linux/arm64. The first three stages run on the machine that builds, whatever is being built for: what they
# make is JavaScript and does not depend on the processor (checked below), and Node under emulation is slow and unreliable.

FROM --platform=$BUILDPLATFORM node:24-bookworm-slim AS base
ENV PNPM_HOME=/pnpm COREPACK_HOME=/corepack COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=1
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml .pnpmfile.cjs ./
RUN corepack enable && corepack install && pnpm fetch
COPY . .

FROM base AS web
RUN pnpm install --frozen-lockfile --offline --filter "@koles/web..." && pnpm --filter @koles/web build

FROM base AS server
# `pnpm fetch` above has unpacked the tools of the build too; the image takes what the server needs and nothing else
RUN rm -rf node_modules && pnpm install --frozen-lockfile --offline --prod --filter "@koles/server..." --filter "@koles/cli..."
# machine code (an ELF file) would be of the building machine: then this stage needs the target's platform
RUN found="$(LC_ALL=C grep -rlaP '^\x7fELF' node_modules packages apps/server || true)"; [ -z "$found" ] || { echo "compiled for one processor:"; echo "$found"; exit 1; }

FROM node:24-bookworm-slim
LABEL io.modelcontextprotocol.server.name="io.github.koleshq/koles"
ENV NODE_ENV=production PORT=8080 KOLES_SERVE_WEB=1 KOLES_FILES_DIR=/data/files
WORKDIR /app
COPY docker/entrypoint.sh /usr/local/bin/koles-entrypoint
COPY docker/kolesctl.sh /usr/local/bin/kolesctl
COPY --from=server /app/package.json ./
COPY --from=server /app/node_modules ./node_modules
COPY --from=server /app/packages ./packages
COPY --from=server /app/apps/server ./apps/server
COPY --from=web /app/apps/web/dist ./apps/web/dist
COPY THIRD_PARTY_NOTICES.md ./
RUN mkdir -p /data/files && chown -R node:node /data
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=5s --start-period=60s --retries=6 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/v1/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# the entry point leaves root at once: the server runs as `node`
ENTRYPOINT ["koles-entrypoint"]
CMD ["node", "apps/server/src/main.ts"]
