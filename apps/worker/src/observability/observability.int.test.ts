import { describe, expect, it } from 'vitest';
import { createUser, prisma } from '../test/integration/db.js';
import { runRetention } from './retention.js';
import { createUsageTracker, overDailyCap } from './usage.js';


const now = new Date('2026-12-08T12:00:00Z');
const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000);

describe('observabilidade no Postgres real', () => {
  it('trackUsage grava custo inteiro e o teto diário soma só o dia do usuário', async () => {
    const u = await createUser(prisma);
    const tracker = createUsageTracker({ db: prisma, now: () => now });
    const response = { model: 'claude-opus-5-5', usage: { input_tokens: 100_000, output_tokens: 20_000 } };
    await tracker.track({ userId: u.id, feature: 'chat', response });
    const row = await prisma.llmUsage.findFirstOrThrow();
    expect(Number.isInteger(row.costMicros)).toBe(true);
    expect(row.costMicros).toBe(800_000); // 0,4 + 0,4 USD
    expect(await overDailyCap(prisma, u, { capMicros: 1_000_000, now })).toEqual({ over: false, spentMicros: 800_000 });
    await tracker.track({ userId: u.id, feature: 'chat', response });
    expect((await overDailyCap(prisma, u, { capMicros: 1_000_000, now })).over).toBe(true);
  });

  it('retenção apaga só o que passou de 90 dias e nunca dados financeiros', async () => {
    const u = await createUser(prisma);
    await prisma.llmUsage.createMany({ data: [
      { userId: u.id, feature: 'chat', model: 'm', costMicros: 1, createdAt: daysAgo(91) },
      { userId: u.id, feature: 'chat', model: 'm', costMicros: 1, createdAt: daysAgo(89) },
    ] });
    await prisma.jobRun.create({ data: { job: 'x', status: 'OK', startedAt: daysAgo(120) } });
    await prisma.stripeEvent.create({ data: { id: 'evt_old', type: 't', processedAt: daysAgo(100) } });
    await prisma.expense.create({ data: { userId: u.id, amountCents: 100, category: 'OUTROS', description: 'antigo', paidAt: daysAgo(400) } });

    const res = await runRetention({ db: prisma, now: () => now });
    expect(res).toMatchObject({ llmUsage: 1, jobRuns: 1, stripeEvents: 1 });
    expect(await prisma.llmUsage.count()).toBe(1);
    expect(await prisma.expense.count()).toBe(1);
  });
});
