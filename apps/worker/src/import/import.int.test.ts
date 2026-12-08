import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createUser, prisma } from '../test/integration/db.js';
import type { Categorizer } from './categorize.js';
import { createImporter } from './index.js';


const fixture = (name: string) => readFileSync(new URL(`../../test/fixtures/${name}`, import.meta.url));
const categorizer: Categorizer = { categorize: async () => new Map() };

describe('importação de extrato no Postgres real', () => {
  it.each([
    ['banco-latin1.ofx', 'extrato.ofx'],
    ['nubank-cartao.csv', 'nubank.csv'],
    ['inter-conta.csv', 'inter.csv'],
  ])('%s: reimportar não duplica (únicos por externalId/importHash)', async (file, name) => {
    const u = await createUser(prisma);
    const importer = createImporter({ db: prisma, categorizer });
    const first = await importer.importStatement(u, fixture(file), name);
    expect(first.inserted).toBeGreaterThan(0);
    const total = (await prisma.expense.count()) + (await prisma.income.count());
    const second = await importer.importStatement(u, fixture(file), name);
    expect(second.inserted).toBe(0);
    expect((await prisma.expense.count()) + (await prisma.income.count())).toBe(total);
  });

  it('o mesmo extrato em dois usuários grava para os dois (únicos são por usuário)', async () => {
    const [a, b] = [await createUser(prisma), await createUser(prisma)];
    const importer = createImporter({ db: prisma, categorizer });
    const ra = await importer.importStatement(a, fixture('banco-latin1.ofx'), 'x.ofx');
    const rb = await importer.importStatement(b, fixture('banco-latin1.ofx'), 'x.ofx');
    expect(rb.inserted).toBe(ra.inserted);
  });

  it('importações simultâneas do mesmo arquivo não duplicam', async () => {
    const u = await createUser(prisma);
    const importer = createImporter({ db: prisma, categorizer });
    const [r1, r2] = await Promise.all([
      importer.importStatement(u, fixture('banco-latin1.ofx'), 'x.ofx'),
      importer.importStatement(u, fixture('banco-latin1.ofx'), 'x.ofx'),
    ]);
    const solo = await createUser(prisma);
    const ref = await importer.importStatement(solo, fixture('banco-latin1.ofx'), 'x.ofx');
    expect(r1.inserted + r2.inserted).toBe(ref.inserted);
  });
});
