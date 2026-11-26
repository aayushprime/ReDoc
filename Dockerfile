# syntax=docker/dockerfile:1.7
# One Dockerfile, several targets: api, worker, migrate, web.

FROM node:24-alpine AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
RUN corepack enable && corepack prepare pnpm@10.34.9 --activate
WORKDIR /repo

# ---- install + build everything once (turbo builds in dependency order) ----
FROM base AS build
COPY . .
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile
RUN pnpm turbo run build
# Self-contained, production-only bundles per deployable (workspace deps copied in).
RUN pnpm --filter @redoc/api deploy --prod --legacy /out/api \
 && pnpm --filter @redoc/worker deploy --prod --legacy /out/worker \
 && pnpm --filter @redoc/db deploy --prod --legacy /out/db

# ---- dev tooling image (demo seeder); has the whole built workspace incl. dev deps ----
FROM build AS tools
CMD ["pnpm", "--filter", "@redoc/integration-tests", "seed:demo"]

# ---- runtime images ----
FROM node:24-alpine AS runtime
ENV NODE_ENV=production
RUN addgroup -S app && adduser -S app -G app && mkdir -p /data/blobs && chown -R app:app /data
WORKDIR /app
USER app

FROM runtime AS api
COPY --from=build --chown=app:app /out/api /app
EXPOSE 3001
HEALTHCHECK --interval=10s --timeout=3s --retries=5 CMD wget -qO- http://127.0.0.1:3001/health || exit 1
CMD ["node", "dist/main.js"]

FROM runtime AS worker
COPY --from=build --chown=app:app /out/worker /app
CMD ["node", "dist/main.js"]

FROM runtime AS migrate
COPY --from=build --chown=app:app /out/db /app
CMD ["sh", "-c", "node dist/cli/migrate.js && node dist/cli/seed.js"]

FROM nginx:1.29-alpine AS web
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --chmod=755 apps/web/basic-auth.sh /docker-entrypoint.d/40-basic-auth.sh
COPY --from=build /repo/apps/web/dist /usr/share/nginx/html
EXPOSE 80
