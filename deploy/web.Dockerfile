# syntax=docker/dockerfile:1
# Painel (Next.js). Build a partir da raiz do repositório:
#   docker build -f deploy/web.Dockerfile --build-arg WORKER_URL=http://<worker>.internal:3001 .
# WORKER_URL entra no build: o Next grava os rewrites (/web/* -> worker) no manifesto de rotas.

FROM node:22-bookworm-slim AS base
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g pnpm@9.15.4
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1

FROM base AS build
ARG WORKER_URL
ARG NEXT_PUBLIC_APP_URL
RUN test -n "$WORKER_URL" || (echo "Defina --build-arg WORKER_URL" >&2; exit 1)
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/web/package.json apps/web/
COPY packages/db/package.json packages/db/
COPY packages/db/prisma packages/db/prisma
RUN pnpm install --frozen-lockfile --filter @assessoria/web...
COPY packages/db packages/db
COPY apps/web apps/web
# /termos e /privacidade são geradas no build a partir destes arquivos.
COPY docs/legal docs/legal
RUN WORKER_URL="$WORKER_URL" NEXT_PUBLIC_APP_URL="$NEXT_PUBLIC_APP_URL" NODE_ENV=production \
    pnpm --filter @assessoria/web build

FROM base AS runtime
ENV NODE_ENV=production
COPY --from=build /app /app
WORKDIR /app/apps/web
USER node
EXPOSE 3000
CMD ["node", "node_modules/next/dist/bin/next", "start", "-p", "3000"]
