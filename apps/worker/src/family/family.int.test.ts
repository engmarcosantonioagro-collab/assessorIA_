import { describe, expect, it } from 'vitest';
import { createUser, prisma } from '../test/integration/db.js';
import { createHouseholdService, FamilyError } from './household.js';
import { familyScope } from './scope.js';


const familyPlan = { plan: 'FAMILY' as const, subscriptionStatus: 'ACTIVE' as const, currentPeriodEnd: new Date('2027-01-01') };

describe('família no Postgres real', () => {
  it('convite de uso único: duas entradas simultâneas com o mesmo código, só uma passa', async () => {
    const owner = await createUser(prisma, familyPlan);
    const [a, b] = [await createUser(prisma), await createUser(prisma)];
    const service = createHouseholdService(prisma);
    const { code } = await service.createInvite(owner);
    const body = code.replace(/^FAM-/, '');

    const results = await Promise.allSettled([service.join(a, body), service.join(b, body)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(FamilyError);
    expect(await prisma.user.count({ where: { householdId: { not: null } } })).toBe(2);
  });

  it('isolamento: privados dos outros membros não aparecem; metas não somam nenhum privado', async () => {
    const ana = await createUser(prisma, familyPlan);
    const bia = await createUser(prisma);
    const intruso = await createUser(prisma);
    const hh = await prisma.household.create({ data: { ownerId: ana.id } });
    await prisma.user.update({ where: { id: ana.id }, data: { householdId: hh.id, householdJoinedAt: new Date('2026-10-01') } });
    await prisma.user.update({ where: { id: bia.id }, data: { householdId: hh.id, householdJoinedAt: new Date('2026-10-02') } });
    const paidAt = new Date('2026-12-02T15:00:00Z');
    const add = (userId: string, amountCents: number, isPrivate = false, deletedAt: Date | null = null) =>
      prisma.expense.create({ data: { userId, amountCents, category: 'MERCADO', description: 'x', paidAt, private: isPrivate, deletedAt } });
    await add(ana.id, 100);
    await add(ana.id, 200, true);
    await add(bia.id, 400);
    await add(bia.id, 800, true);
    await add(bia.id, 1600, false, new Date());
    await add(intruso.id, 3200);

    const scope = familyScope(prisma);
    const sum = async (where: object) => (await prisma.expense.aggregate({ where, _sum: { amountCents: true } }))._sum.amountCents;
    const anaNow = (await prisma.user.findUniqueOrThrow({ where: { id: ana.id } }));
    const biaNow = (await prisma.user.findUniqueOrThrow({ where: { id: bia.id } }));
    expect(await sum(await scope.visibleExpenses(anaNow))).toBe(100 + 200 + 400);
    expect(await sum(await scope.visibleExpenses(biaNow))).toBe(100 + 400 + 800);
    expect(await sum(await scope.goalExpenses(biaNow))).toBe(100 + 400);
    expect(await scope.budgetOwnerId(biaNow)).toBe(ana.id);
    expect(await scope.hasAccessFamily(biaNow, new Date('2026-12-08'))).toBe(true);
  });

  it('dono sai: posse e metas passam ao mais antigo, numa transação', async () => {
    const ana = await createUser(prisma, familyPlan);
    const bia = await createUser(prisma);
    const caio = await createUser(prisma);
    const hh = await prisma.household.create({ data: { ownerId: ana.id } });
    for (const [u, d] of [[ana, '2026-10-01'], [bia, '2026-10-02'], [caio, '2026-10-03']] as const) {
      await prisma.user.update({ where: { id: u.id }, data: { householdId: hh.id, householdJoinedAt: new Date(d) } });
    }
    await prisma.goal.create({ data: { userId: ana.id, category: null, monthlyLimitCents: 300000 } });
    const res = await createHouseholdService(prisma).leave(await prisma.user.findUniqueOrThrow({ where: { id: ana.id } }));
    expect(res).toMatchObject({ newOwnerId: bia.id, dissolved: false });
    expect((await prisma.household.findUniqueOrThrow({ where: { id: hh.id } })).ownerId).toBe(bia.id);
    expect(await prisma.goal.count({ where: { userId: bia.id } })).toBe(1);
  });
});
