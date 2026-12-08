import { defineConfig } from 'vitest/config';

/**
 * Testes unitários (banco em memória, sem rede). A integração com Postgres/Redis reais (Testcontainers)
 * fica em vitest.integration.config.ts (`*.int.test.ts`).
 */
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    exclude: ['src/**/*.int.test.ts', 'node_modules/**', 'dist/**'],
    environment: 'node',
    restoreMocks: true,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: [
        'src/**/*.test.ts',
        'src/test/**',
        // Bootstrap do processo (só liga as peças; coberto pelo typecheck e pela integração).
        'src/index.ts',
      ],
      reporter: ['text-summary', 'text', 'html', 'lcov', 'json-summary'],
      reportsDirectory: 'coverage',
      thresholds: {
        // Piso global do projeto.
        lines: 70,
        statements: 70,
        functions: 70,
        branches: 70,
        // Áreas críticas (isolamento da família, dinheiro de extratos, loop da IA): piso mais alto.
        'src/family/**': { lines: 95, statements: 95, functions: 90, branches: 85 },
        'src/import/**': { lines: 95, statements: 95, functions: 95, branches: 85 },
        'src/orchestrator.ts': { lines: 90, statements: 90, functions: 90, branches: 80 },
      },
    },
  },
});
