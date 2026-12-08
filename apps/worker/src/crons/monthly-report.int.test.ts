import { describe, expect, it, vi } from 'vitest';
import { createUser, prisma } from '../test/integration/db.js';
import { runMonthlyReport } from './monthly-report.js';


describe('relatório mensal no Postgres real', () => {
  it('duas instâncias do cron ao mesmo tempo: cada usuário recebe um relatório só', async () => {
    const pro = { plan: 'PRO' as const, subscriptionStatus: 'ACTIVE' as const, currentPeriodEnd: new Date('2027-02-01'), lastInboundAt: new Date('2026-11-30T12:00:00Z') };
    const users = [await createUser(prisma, pro), await createUser(prisma, pro)];
    for (const u of users) {
      await prisma.expense.create({ data: { userId: u.id, amountCents: 4590, category: 'MERCADO', description: 'mercado', paidAt: new Date('2026-11-10T15:00:00Z') } });
    }
    const sendDocumentTemplate = vi.fn(async () => ({ ok: true as const, messageId: 'm' }));
    const sendDocument = vi.fn(async () => ({ ok: true as const, messageId: 'm' }));
    // 1º de dezembro, 08:10 em Campo Grande (UTC-4)
    const now = new Date('2026-12-01T12:10:00Z');
    const deps = { db: prisma, sendDocument, sendDocumentTemplate, now: () => now };

    const [a, b] = await Promise.all([runMonthlyReport(deps), runMonthlyReport(deps)]);
    expect(a.sent + b.sent).toBe(2);
    expect(sendDocument.mock.calls.length + sendDocumentTemplate.mock.calls.length).toBe(2);
    expect(await prisma.monthlyReport.count({ where: { status: 'SENT', month: '2026-11' } })).toBe(2);

    const again = await runMonthlyReport(deps);
    expect(again.sent).toBe(0);
  });
});
