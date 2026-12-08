import { Prisma } from '@assessoria/db';
import { describe, expect, it } from 'vitest';
import { createUser, prisma } from '../test/integration/db.js';
import { deleteAccount } from './delete.js';


async function seedEverything(userId: string) {
  const now = new Date('2026-12-01T12:00:00Z');
  await prisma.expense.create({ data: { userId, amountCents: 5230, category: 'MERCADO', description: 'mercado', paidAt: now } });
  await prisma.income.create({ data: { userId, amountCents: 350000, category: 'SALARIO', description: 'salário', receivedAt: now } });
  await prisma.goal.create({ data: { userId, category: 'MERCADO', monthlyLimitCents: 80000 } });
  await prisma.categoryCache.create({ data: { userId, kind: 'EXPENSE', normDesc: `mercado-${userId}`, category: 'MERCADO' } });
  await prisma.webSession.create({ data: { userId, tokenHash: `s-${userId}`, expiresAt: new Date('2027-01-01') } });
  await prisma.webLoginToken.create({ data: { userId, tokenHash: `t-${userId}`, expiresAt: new Date('2027-01-01') } });
  await prisma.recurring.create({
    data: { userId, normDesc: 'netflix', description: 'Netflix', category: 'ASSINATURAS', periodDays: 30, amountCents: 5590, lastAmountCents: 5590, occurrences: 3, lastSeenAt: now, nextAt: now },
  });
  await prisma.monthlyReport.create({ data: { userId, month: '2026-11', status: 'SENT' } });
  await prisma.llmUsage.create({ data: { userId, feature: 'chat', model: 'claude-opus-5-5', costMicros: 1234 } });
}

describe('exclusão de conta no Postgres real', () => {
  it('sem a cascata explícita, a chave estrangeira impede apagar o usuário', async () => {
    const u = await createUser(prisma);
    await seedEverything(u.id);
    await expect(prisma.user.delete({ where: { id: u.id } })).rejects.toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
  });

  it('deleteAccount apaga tudo do usuário, anonimiza o uso de IA e preserva os outros', async () => {
    const ana = await createUser(prisma);
    const bia = await createUser(prisma);
    await seedEverything(ana.id);
    await seedEverything(bia.id);
    const hh = await prisma.household.create({ data: { ownerId: ana.id } });
    await prisma.user.updateMany({ where: { id: { in: [ana.id, bia.id] } }, data: { householdId: hh.id, householdJoinedAt: new Date() } });
    await prisma.user.update({ where: { id: bia.id }, data: { householdJoinedAt: new Date(Date.now() + 1000) } });
    await prisma.householdInvite.create({ data: { householdId: hh.id, codeHash: 'h1', createdById: ana.id, expiresAt: new Date('2027-01-01') } });

    const res = await deleteAccount(ana.id, { db: prisma });
    expect(res.family).toMatchObject({ newOwnerId: bia.id, dissolved: false });

    expect(await prisma.user.findUnique({ where: { id: ana.id } })).toBeNull();
    for (const model of ['expense', 'income', 'goal', 'categoryCache', 'webSession', 'webLoginToken', 'recurring', 'monthlyReport'] as const) {
      const count = await (prisma[model] as unknown as { count: (a: object) => Promise<number> }).count({ where: { userId: ana.id } });
      expect(count, model).toBe(0);
    }
    expect(await prisma.llmUsage.count({ where: { userId: null } })).toBe(1);
    expect(await prisma.household.findUnique({ where: { id: hh.id } })).toMatchObject({ ownerId: bia.id, deletedAt: null });
    expect(await prisma.householdInvite.count()).toBe(0);
    expect(await prisma.expense.count({ where: { userId: bia.id } })).toBe(1);
  });
});
