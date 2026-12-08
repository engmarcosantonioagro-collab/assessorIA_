# syntax=docker/dockerfile:1
# Worker (Fastify + BullMQ + crons). Build a partir da raiz do repositório:
#   docker build -f deploy/worker.Dockerfile .
# Node 22 = mesma versão do CI. O pacote @assessoria/db é TypeScript puro: o Node (>= 22.18) remove os tipos ao importar.

FROM node:22-bookworm-slim AS base
# openssl: exigido pelo engine do Prisma.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g pnpm@9.15.4
WORKDIR /app

FROM base AS build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/worker/package.json apps/worker/
COPY packages/db/package.json packages/db/
# O postinstall do pacote db roda `prisma generate`: o schema precisa estar presente.
COPY packages/db/prisma packages/db/prisma
# Inclui as devDependencies: o CLI do Prisma é usado no release_command (migrate deploy).
RUN pnpm install --frozen-lockfile --filter @assessoria/worker...
COPY packages/db packages/db
COPY apps/worker apps/worker
RUN pnpm --filter @assessoria/worker build

FROM base AS runtime
ENV NODE_ENV=production
COPY --from=build /app /app
# Sem root. Mídia vai para o tmpdir (withMediaFile apaga no finally); nada é gravado em /app.
USER node
EXPOSE 3001
CMD ["node", "apps/worker/dist/index.js"]
