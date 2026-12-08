import { defineConfig } from 'vitest/config';

/** Integração com Postgres e Redis reais via Testcontainers (precisa de Docker). */
export default defineConfig({
  test: {
    include: ['src/**/*.int.test.ts'],
    environment: 'node',
    // Uma vez por execução: sobe os containers e roda `prisma migrate deploy`.
    globalSetup: ['src/test/integration/global-setup.ts'],
    // Antes de cada teste: TRUNCATE em todas as tabelas (e FLUSHDB no Redis).
    setupFiles: ['src/test/integration/setup.ts'],
    // Um banco para todos: um único processo, arquivos em sequência (sem corrida entre TRUNCATE e testes).
    pool: 'forks',
    poolOptions: { forks: { singleFork: true } },
    testTimeout: 30_000,
    hookTimeout: 180_000,
  },
});
