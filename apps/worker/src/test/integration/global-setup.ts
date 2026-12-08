import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  interface ProvidedContext {
    databaseUrl: string;
    redisUrl: string;
  }
}

const DB_DIR = fileURLToPath(new URL('../../../../../packages/db', import.meta.url));

/**
 * Sobe Postgres 16 e Redis 7 (mesmas versões do docker-compose) e aplica as migrations reais com
 * `prisma migrate deploy` — os testes de integração rodam contra o esquema que vai para produção.
 * Precisa de Docker (no GitHub Actions o runner ubuntu já tem).
 */
export default async function setup(project: TestProject) {
  let pg: StartedPostgreSqlContainer;
  let redis: StartedRedisContainer;
  try {
    [pg, redis] = await Promise.all([
      new PostgreSqlContainer('postgres:16-alpine').withDatabase('assessoria_test').start(),
      new RedisContainer('redis:7-alpine').start(),
    ]);
  } catch (err) {
    throw new Error(
      `Testes de integração precisam de Docker (Testcontainers). Inicie o Docker e rode de novo.\nCausa: ${(err as Error).message}`,
    );
  }

  const databaseUrl = pg.getConnectionUri();
  execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
    cwd: DB_DIR,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: 'inherit',
  });

  project.provide('databaseUrl', databaseUrl);
  project.provide('redisUrl', redis.getConnectionUrl());

  return async () => {
    await Promise.all([pg.stop(), redis.stop()]);
  };
}
