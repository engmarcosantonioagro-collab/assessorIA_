import { DateTime } from 'luxon';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeDb, createFakeFinanceDb } from '../test/fake-db.js';
import {
  buildWeeklySummary,
  comparisonText,
  goalRisk,
  goalsText,
  isSendTime,
  runWeeklySummary,
  summaryText,
  templateParams,
  topText,
  WEEKLY_SUMMARY_TEMPLATE,
  weekKey,
} from './weekly-summary.js';

const TZ = 'America/Campo_Grande'; // UTC-4
// Domingo 13/12/2026, 19h05 em Campo Grande (semana ISO 2026-W50: seg 07/12 a dom 13/12).
const SUNDAY_19 = new Date('2026-12-13T23:05:00Z');
const local = (iso: string, zone = TZ) => DateTime.fromISO(iso, { zone });
const at = (iso: string) => local(iso).toJSDate();

describe('cálculo', () => {
  const entries = [
    { amountCents: 50000, category: 'MERCADO' as const, paidAt: at('2026-12-08T10:00') },
    { amountCents: 12000, category: 'TRANSPORTE' as const, paidAt: at('2026-12-09T10:00') },
    { amountCents: 30000, category: 'ALIMENTACAO' as const, paidAt: at('2026-12-13T12:00') },
    { amountCents: 8000, category: 'LAZER' as const, paidAt: at('2026-12-10T12:00') },
    { amountCents: 1000, category: 'LAZER' as const, paidAt: at('2026-12-07T00:30') }, // segunda 00h30: conta
    { amountCents: 70000, category: 'MERCADO' as const, paidAt: at('2026-12-06T23:30') }, // domingo anterior
    { amountCents: 20000, category: 'LAZER' as const, paidAt: at('2026-12-01T12:00') }, // semana anterior, mesmo mês
  ];

  it('total, semana anterior, top 3 e metas em risco', () => {
    const s = buildWeeklySummary(entries, [{ category: 'LAZER', monthlyLimitCents: 30000 }, { category: 'MERCADO', monthlyLimitCents: 500000 }], local('2026-12-13T19:05'));
    expect(s.weekKey).toBe('2026-W50');
    expect([s.from, s.to]).toEqual(['07/12', '13/12']);
    expect(s.totalCents).toBe(101000);
    expect(s.previousCents).toBe(90000);
    expect(s.top).toEqual([
      { category: 'MERCADO', cents: 50000 },
      { category: 'ALIMENTACAO', cents: 30000 },
      { category: 'TRANSPORTE', cents: 12000 },
    ]);
    // Lazer no mês: 200 + 10 + 80 = 290 de 300 → 96%.
    expect(s.goalsAtRisk).toEqual([{ category: 'LAZER', limitCents: 30000, spentCents: 29000, pct: 96, exceeded: false }]);
  });

  it('meta do total do mês (category null) soma tudo do mês', () => {
    const s = buildWeeklySummary(entries, [{ category: null, monthlyLimitCents: 100000 }], local('2026-12-13T19:05'));
    // Tudo é de dezembro: R$ 1.910,00 de R$ 1.000,00 → estourou.
    expect(s.goalsAtRisk[0]).toMatchObject({ category: null, spentCents: 191000, exceeded: true });
  });

  it('regra de risco: ≥90% ou ≥50% gastando mais rápido que o mês', () => {
    const mid = local('2026-12-15T19:00'); // metade do mês (~48%)
    expect(goalRisk({ category: 'LAZER', monthlyLimitCents: 1000 }, 900, mid)).not.toBeNull();
    expect(goalRisk({ category: 'LAZER', monthlyLimitCents: 1000 }, 600, mid)).not.toBeNull();
    expect(goalRisk({ category: 'LAZER', monthlyLimitCents: 1000 }, 550, mid)).toBeNull();
    expect(goalRisk({ category: 'LAZER', monthlyLimitCents: 1000 }, 400, local('2026-12-03T19:00'))).toBeNull();
    expect(goalRisk({ category: 'LAZER', monthlyLimitCents: 1000 }, 1200, mid)).toMatchObject({ exceeded: true, pct: 120 });
    expect(goalRisk({ category: 'LAZER', monthlyLimitCents: 0 }, 100, mid)).toBeNull();
  });

  it('semana ISO e hora de envio no fuso do usuário', () => {
    expect(weekKey(local('2027-01-03T19:00'))).toBe('2026-W53');
    expect(isSendTime(local('2026-12-13T19:00'))).toBe(true);
    expect(isSendTime(local('2026-12-13T23:59'))).toBe(true);
    expect(isSendTime(local('2026-12-13T18:59'))).toBe(false);
    expect(isSendTime(local('2026-12-14T19:00'))).toBe(false);
  });
});

describe('textos', () => {
  it('comparação', () => {
    expect(comparisonText({ totalCents: 110000, previousCents: 100000 })).toBe('10% a mais que a semana anterior (R$ 1.000,00)');
    expect(comparisonText({ totalCents: 75000, previousCents: 100000 })).toBe('25% a menos que a semana anterior (R$ 1.000,00)');
    expect(comparisonText({ totalCents: 100100, previousCents: 100000 })).toBe('R$ 1,00 a mais que a semana anterior (R$ 1.000,00)');
    expect(comparisonText({ totalCents: 5000, previousCents: 5000 })).toBe('igual à semana anterior (R$ 50,00)');
    expect(comparisonText({ totalCents: 5000, previousCents: 0 })).toBe('sem gastos na semana anterior para comparar');
  });

  it('top e metas', () => {
    expect(topText({ top: [] })).toBe('nenhum gasto registrado');
    expect(topText({ top: [{ category: 'MERCADO', cents: 50000 }, { category: 'CUIDADOS_PESSOAIS', cents: 100 }] })).toBe(
      '1. Mercado R$ 500,00 · 2. Cuidados pessoais R$ 1,00',
    );
    expect(goalsText({ goalsAtRisk: [] })).toBe('nenhuma meta em risco');
    expect(
      goalsText({
        goalsAtRisk: [
          { category: null, limitCents: 300000, spentCents: 310000, pct: 103, exceeded: true },
          { category: 'LAZER', limitCents: 40000, spentCents: 36800, pct: 92, exceeded: false },
        ],
      }),
    ).toBe('Total do mês: limite estourado (R$ 3.100,00 de R$ 3.000,00) · Lazer: 92% de R$ 400,00');
  });

  it('parâmetros do template não têm quebra de linha; texto livre tem', () => {
    const s = buildWeeklySummary(
      [{ amountCents: 1000, category: 'MERCADO', paidAt: at('2026-12-08T10:00') }],
      [{ category: 'MERCADO', monthlyLimitCents: 1000 }],
      local('2026-12-13T19:05'),
    );
    const params = templateParams({ name: 'Ana Paula' }, s);
    expect(params).toHaveLength(5);
    expect(params[0]).toBe('Ana');
    expect(params.every((p) => !/[\n\t]| {4}/.test(p))).toBe(true);
    expect(summaryText({ name: null }, s)).toContain('\n⚠️ *Metas em risco:*');
  });
});

describe('runWeeklySummary', () => {
  let users: ReturnType<typeof createFakeDb>;
  let fin: ReturnType<typeof createFakeFinanceDb>;
  let sendText: ReturnType<typeof vi.fn>;
  let sendTemplate: ReturnType<typeof vi.fn>;
  let n = 0;
  const deps = (now = SUNDAY_19, batchSize?: number) => ({
    db: { ...users.raw, ...(fin.db as object) } as never,
    sendText: sendText as never,
    sendTemplate: sendTemplate as never,
    now: () => now,
    batchSize,
  });

  async function optedIn(over: Record<string, unknown> = {}) {
    const u = await users.raw.user.create({
      data: { phoneHash: `h${++n}`, name: 'Ana Paula', weeklySummaryOptIn: true, termsAcceptedAt: new Date('2026-11-01'), ...over } as never,
    });
    await fin.expense.create({ data: { userId: u.id, amountCents: 5230, category: 'MERCADO', description: 'mercado', paidAt: at('2026-12-10T12:00') } });
    return u;
  }

  beforeEach(() => {
    users = createFakeDb();
    fin = createFakeFinanceDb();
    sendText = vi.fn(async () => ({ ok: true, messageId: 'm' }));
    sendTemplate = vi.fn(async () => ({ ok: true, messageId: 'm' }));
  });

  it('envia o template só para quem tem opt-in, no domingo às 19h do fuso de cada um', async () => {
    await optedIn({ id: 'cg' });
    await optedIn({ id: 'acre', timezone: 'America/Rio_Branco' }); // UTC-5: ainda são 18h05
    await optedIn({ id: 'sp', timezone: 'America/Sao_Paulo' }); // UTC-3: 20h05
    await optedIn({ id: 'no', weeklySummaryOptIn: false });

    expect(await runWeeklySummary(deps())).toEqual({ sent: 2, failed: 0, skipped: 0 });
    expect(sendTemplate.mock.calls.map((c) => c[0].id).sort()).toEqual(['cg', 'sp']);
    expect(sendTemplate).toHaveBeenCalledWith(expect.objectContaining({ id: 'cg' }), WEEKLY_SUMMARY_TEMPLATE, [
      'Ana',
      'R$ 52,30',
      'sem gastos na semana anterior para comparar',
      '1. Mercado R$ 52,30',
      'nenhuma meta em risco',
    ]);

    // Uma hora depois, o Acre recebe; os outros não recebem de novo.
    expect(await runWeeklySummary(deps(new Date(SUNDAY_19.getTime() + 3600_000)))).toEqual({ sent: 1, failed: 0, skipped: 0 });
    expect(sendTemplate.mock.calls.at(-1)![0].id).toBe('acre');
  });

  it('é idempotente por semana e volta a enviar na semana seguinte', async () => {
    await optedIn({ id: 'a' });
    await runWeeklySummary(deps());
    await runWeeklySummary(deps(new Date(SUNDAY_19.getTime() + 2 * 3600_000)));
    expect(sendTemplate).toHaveBeenCalledTimes(1);
    expect(users.userRows()[0]!.weeklySummarySentWeek).toBe('2026-W50');

    const nextSunday = new Date(SUNDAY_19.getTime() + 7 * 24 * 3600_000);
    expect((await runWeeklySummary(deps(nextSunday))).sent).toBe(1);
    expect(users.userRows()[0]!.weeklySummarySentWeek).toBe('2026-W51');
  });

  it('dentro da janela de 24h manda texto livre', async () => {
    await optedIn({ lastInboundAt: new Date(SUNDAY_19.getTime() - 3600_000) });
    await runWeeklySummary(deps());
    expect(sendTemplate).not.toHaveBeenCalled();
    expect(sendText.mock.calls[0]![1]).toContain('📊 *Resumo da semana* (07/12 a 13/12)');
  });

  it('falha no envio libera para a próxima hora', async () => {
    await optedIn();
    sendTemplate.mockResolvedValueOnce({ ok: false, reason: 'api_error', status: 500, error: 'x' });
    expect(await runWeeklySummary(deps())).toEqual({ sent: 0, failed: 1, skipped: 0 });
    expect(users.userRows()[0]!.weeklySummarySentWeek).toBeNull();
    expect((await runWeeklySummary(deps())).sent).toBe(1);
  });

  it('sem gastos nesta semana nem na anterior: não manda nada', async () => {
    const u = await optedIn();
    fin.expenses[0]!.deletedAt = new Date(); // gasto excluído não conta
    expect(await runWeeklySummary(deps())).toEqual({ sent: 0, failed: 0, skipped: 1 });
    expect(users.userRows().find((r) => r.id === u.id)!.weeklySummarySentWeek).toBeNull();
  });

  it('não envia fora do domingo nem para quem não aceitou os termos', async () => {
    await optedIn({ termsAcceptedAt: null });
    await optedIn();
    expect((await runWeeklySummary(deps(new Date('2026-12-12T23:05:00Z')))).sent).toBe(0);
    expect((await runWeeklySummary(deps())).sent).toBe(1);
  });

  it('pagina os usuários', async () => {
    for (let i = 0; i < 5; i++) await optedIn();
    expect((await runWeeklySummary(deps(SUNDAY_19, 2))).sent).toBe(5);
  });

  it('metas em risco entram no template', async () => {
    const u = await optedIn();
    await fin.goal.create({ data: { userId: u.id, category: 'MERCADO', monthlyLimitCents: 5000 } });
    await runWeeklySummary(deps());
    expect(sendTemplate.mock.calls[0]![2][4]).toBe('Mercado: limite estourado (R$ 52,30 de R$ 50,00)');
  });
});
