import type { User } from '@assessoria/db';
import { DateTime } from 'luxon';
import { describe, expect, it, vi } from 'vitest';
import { createFakeWebDb } from '../test/fake-db.js';
import { createFinanceRegistry } from '../tools/finance.js';
import type { ToolContext } from '../tools/registry.js';
import { analyzeSeries, checkPriceChange, detectRecurring, median, monthlyEquivalent, typicalAmount, type Entry } from './detect.js';
import { PRICE_CHANGE_TEMPLATE, REMINDER_TEMPLATE, runRecurringDetection, runRecurringReminder } from './reminder.js';

const TZ = 'America/Campo_Grande';
const local = (iso: string) => DateTime.fromISO(iso, { zone: TZ });
/** Domingo, 7/12/2026, 02:30 no fuso do usuário. */
const DETECT_AT = local('2026-12-07T02:30').toJSDate();
/** 09:00 do mesmo dia. */
const REMIND_AT = local('2026-12-07T09:00').toJSDate();

function entry(day: string, amountCents: number, description = 'Netflix'): Entry {
  return { amountCents, category: 'ASSINATURAS' as Entry['category'], description, paidAt: local(`${day}T10:00`).toJSDate() };
}
const monthly = (months: string[], cents: number | number[], description = 'Netflix') =>
  months.map((m, i) => entry(m, Array.isArray(cents) ? cents[i]! : cents, description));

async function world() {
  const w = createFakeWebDb();
  const db = w.db as unknown as Record<string, { create: (a: { data: Record<string, unknown> }) => Promise<Record<string, unknown>> }>;
  const mk = async (name: string, extra: Partial<User> = {}) =>
    (await db.user!.create({ data: { name, phoneHash: `h-${name}`, termsAcceptedAt: new Date('2026-01-01'), timezone: TZ, ...extra } })) as unknown as User;
  const addExpenses = async (u: User, entries: Entry[]) => {
    for (const e of entries) await db.expense!.create({ data: { userId: u.id, ...e } });
  };
  return { w, mk, addExpenses };
}

describe('helpers', () => {
  it('median, monthlyEquivalent e checkPriceChange', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([1000, 2000])).toBe(1500);
    expect(monthlyEquivalent(10000, 7)).toBe(43333); // 100 × 52 / 12
    expect(monthlyEquivalent(5590, 30)).toBe(5590);
    expect(monthlyEquivalent(12000, 365)).toBe(1000);
    expect(checkPriceChange(5000, 5500)).toBeNull(); // exatamente 10%: não avisa
    expect(checkPriceChange(5000, 5600)).toEqual({ pct: 12, increased: true });
    expect(checkPriceChange(5000, 4000)).toEqual({ pct: -20, increased: false });
  });

  it('typicalAmount: mediana, aceita um reajuste e rejeita valores soltos', () => {
    expect(typicalAmount([5590, 5590, 5490, 5590])).toBe(5590);
    expect(typicalAmount([3990, 3990, 3990, 3990, 5590, 5590])).toBe(5590);
    expect(typicalAmount([1000, 4000, 1500, 9000, 2500])).toBeNull();
  });
});

describe('analyzeSeries', () => {
  it('detecta mensal com tolerância de dias (28–31 e atrasos)', () => {
    const c = analyzeSeries('netflix', monthly(['2026-07-08', '2026-08-10', '2026-09-08', '2026-10-07', '2026-11-08'], 5590), TZ);
    expect(c).toMatchObject({ periodDays: 30, amountCents: 5590, occurrences: 5 });
    expect(c!.next.toISODate()).toBe('2026-12-08');
  });

  it('detecta semanal e anual', () => {
    const weekly = ['2026-11-02', '2026-11-09', '2026-11-16', '2026-11-23', '2026-11-30'].map((d) => entry(d, 8000, 'Feira'));
    expect(analyzeSeries('feira', weekly, TZ)).toMatchObject({ periodDays: 7, amountCents: 8000 });
    const yearly = [entry('2025-03-10', 19900, 'Anuidade'), entry('2026-03-12', 19900, 'Anuidade')];
    expect(analyzeSeries('anuidade', yearly, TZ)).toMatchObject({ periodDays: 365 });
  });

  it('ignora valores instáveis, intervalos irregulares e repetições insuficientes', () => {
    expect(analyzeSeries('mercado', monthly(['2026-08-05', '2026-09-05', '2026-10-05', '2026-11-05'], [12000, 45000, 8000, 30000]), TZ)).toBeNull();
    expect(analyzeSeries('x', monthly(['2026-08-01', '2026-08-12', '2026-10-20', '2026-11-02'], 5000), TZ)).toBeNull();
    expect(analyzeSeries('x', monthly(['2026-10-08', '2026-11-08'], 5000), TZ)).toBeNull();
  });

  it('dois lançamentos no mesmo dia contam como uma cobrança', () => {
    const e = monthly(['2026-09-08', '2026-10-08', '2026-11-08'], 5590);
    expect(analyzeSeries('netflix', [...e, entry('2026-11-08', 5590)], TZ)).toMatchObject({ occurrences: 3 });
  });
});

describe('detectRecurring', () => {
  it('cria a série, só com os lançamentos do próprio usuário', async () => {
    const { w, mk, addExpenses } = await world();
    const ana = await mk('Ana');
    const bia = await mk('Bia');
    await addExpenses(ana, monthly(['2026-09-08', '2026-10-08', '2026-11-08'], 5590));
    await addExpenses(bia, monthly(['2026-09-15', '2026-10-15'], 2190, 'Spotify'));

    const r = await detectRecurring(ana.id, { db: w.db, now: () => DETECT_AT });
    expect(r).toEqual({ created: 1, updated: 0, stopped: 0, priceChanges: 0 });
    expect(w.recurring.rows).toHaveLength(1);
    expect(w.recurring.rows[0]).toMatchObject({ userId: ana.id, normDesc: 'netflix', periodDays: 30, status: 'ACTIVE' });
    expect(await detectRecurring(bia.id, { db: w.db, now: () => DETECT_AT })).toMatchObject({ created: 0 });
  });

  it('ignora lançamentos excluídos', async () => {
    const { w, mk, addExpenses } = await world();
    const ana = await mk('Ana');
    await addExpenses(ana, monthly(['2026-09-08', '2026-10-08', '2026-11-08'], 5590));
    w.fin.expenses.at(-1)!.deletedAt = new Date();
    expect(await detectRecurring(ana.id, { db: w.db, now: () => DETECT_AT })).toMatchObject({ created: 0 });
  });

  it('é idempotente e não toca em IGNORED', async () => {
    const { w, mk, addExpenses } = await world();
    const ana = await mk('Ana');
    await addExpenses(ana, monthly(['2026-09-08', '2026-10-08', '2026-11-08'], 5590));
    await detectRecurring(ana.id, { db: w.db, now: () => DETECT_AT });
    expect(await detectRecurring(ana.id, { db: w.db, now: () => DETECT_AT })).toMatchObject({ created: 0, updated: 1 });

    w.recurring.rows[0]!.status = 'IGNORED';
    await addExpenses(ana, [entry('2026-12-06', 9990)]);
    await detectRecurring(ana.id, { db: w.db, now: () => DETECT_AT });
    expect(w.recurring.rows[0]).toMatchObject({ status: 'IGNORED', lastAmountCents: 5590 });
  });

  it('marca STOPPED o que parou de cobrar (depois da tolerância)', async () => {
    const { w, mk, addExpenses } = await world();
    const ana = await mk('Ana');
    await addExpenses(ana, monthly(['2026-07-05', '2026-08-05', '2026-09-05', '2026-10-05'], 3490, 'Academia'));
    const t0 = local('2026-10-20T02:30').toJSDate();
    await detectRecurring(ana.id, { db: w.db, now: () => t0 });
    expect(w.recurring.rows[0]).toMatchObject({ status: 'ACTIVE' });

    // Previsto 05/11 + 10 dias de tolerância: em 14/11 ainda está ativo, em 16/11 parou.
    await detectRecurring(ana.id, { db: w.db, now: () => local('2026-11-14T02:30').toJSDate() });
    expect(w.recurring.rows[0]!.status).toBe('ACTIVE');
    const r = await detectRecurring(ana.id, { db: w.db, now: () => local('2026-11-16T02:30').toJSDate() });
    expect(r.stopped).toBe(1);
    expect(w.recurring.rows[0]!.status).toBe('STOPPED');

    // Voltou a cobrar: reativa.
    await addExpenses(ana, [entry('2026-12-05', 3490, 'Academia')]);
    await detectRecurring(ana.id, { db: w.db, now: () => DETECT_AT });
    expect(w.recurring.rows[0]!.status).toBe('ACTIVE');
  });

  it('registra mudança de preço acima de 10% uma única vez e mantém a série após o reajuste', async () => {
    const { w, mk, addExpenses } = await world();
    const ana = await mk('Ana');
    await addExpenses(ana, monthly(['2026-08-08', '2026-09-08', '2026-10-08'], 3990));
    await detectRecurring(ana.id, { db: w.db, now: () => local('2026-10-10T02:30').toJSDate() });

    await addExpenses(ana, [entry('2026-11-08', 5590)]);
    const r = await detectRecurring(ana.id, { db: w.db, now: () => local('2026-11-09T02:30').toJSDate() });
    expect(r.priceChanges).toBe(1);
    expect(w.recurring.rows[0]).toMatchObject({ previousAmountCents: 3990, lastAmountCents: 5590, status: 'ACTIVE', priceChangeNotifiedAt: null });

    // Mesma cobrança, rodando de novo: não registra outra mudança.
    expect((await detectRecurring(ana.id, { db: w.db, now: () => local('2026-11-10T02:30').toJSDate() })).priceChanges).toBe(0);
    // Meses seguintes no preço novo: a série continua ativa (não "para" por instabilidade).
    await addExpenses(ana, monthly(['2026-12-06'], 5590));
    const r2 = await detectRecurring(ana.id, { db: w.db, now: () => DETECT_AT });
    expect(r2).toMatchObject({ priceChanges: 0, stopped: 0 });
    expect(w.recurring.rows[0]).toMatchObject({ status: 'ACTIVE', amountCents: 5590 });
  });

  it('aumento de até 10% atualiza o valor sem aviso', async () => {
    const { w, mk, addExpenses } = await world();
    const ana = await mk('Ana');
    await addExpenses(ana, monthly(['2026-08-08', '2026-09-08', '2026-10-08'], 5000));
    await detectRecurring(ana.id, { db: w.db, now: () => local('2026-10-10T02:30').toJSDate() });
    await addExpenses(ana, [entry('2026-11-08', 5500)]);
    expect((await detectRecurring(ana.id, { db: w.db, now: () => local('2026-11-09T02:30').toJSDate() })).priceChanges).toBe(0);
    expect(w.recurring.rows[0]).toMatchObject({ lastAmountCents: 5500, priceChangedAt: null });
  });

  it('runRecurringDetection percorre só quem aceitou os termos e isola falhas', async () => {
    const { w, mk, addExpenses } = await world();
    const ana = await mk('Ana');
    const sem = await mk('Sem termos', { termsAcceptedAt: null });
    await addExpenses(ana, monthly(['2026-09-08', '2026-10-08', '2026-11-08'], 5590));
    await addExpenses(sem, monthly(['2026-09-08', '2026-10-08', '2026-11-08'], 5590));
    const total = await runRecurringDetection({ db: w.db, now: () => DETECT_AT, batchSize: 1 });
    expect(total).toMatchObject({ users: 1, created: 1 });
    expect(w.recurring.rows.map((r) => r.userId)).toEqual([ana.id]);
  });
});

describe('runRecurringReminder', () => {
  async function setup(lastInboundAt: Date | null = null) {
    const { w, mk, addExpenses } = await world();
    const ana = await mk('Ana Paula', { lastInboundAt });
    await addExpenses(ana, monthly(['2026-09-08', '2026-10-08', '2026-11-08'], 5590));
    await addExpenses(ana, monthly(['2026-09-08', '2026-10-08', '2026-11-08'], 2190, 'Spotify'));
    // Semanal com vencimento amanhã: não gera lembrete.
    await addExpenses(ana, ['2026-11-10', '2026-11-17', '2026-11-24', '2026-12-01'].map((d) => entry(d, 8000, 'Feira')));
    await runRecurringDetection({ db: w.db, now: () => DETECT_AT });
    const sendText = vi.fn(async () => ({ ok: true as const, messageId: 'm1' }));
    const sendTemplate = vi.fn(async () => ({ ok: true as const, messageId: 'm1' }));
    return { w, ana, sendText, sendTemplate };
  }

  it('fora da janela: um template com as cobranças de amanhã; um aviso por nextAt', async () => {
    const { w, sendText, sendTemplate } = await setup();
    const deps = { db: w.db, sendText, sendTemplate, now: () => REMIND_AT };
    expect(await runRecurringReminder(deps)).toMatchObject({ reminders: 2, failed: 0 });
    expect(sendText).not.toHaveBeenCalled();
    expect(sendTemplate).toHaveBeenCalledTimes(1);
    const [, name, params] = sendTemplate.mock.calls[0] as unknown as [unknown, string, string[]];
    expect(name).toBe(REMINDER_TEMPLATE);
    expect(params[0]).toBe('Ana');
    expect(params[1]).toBe('08/12');
    expect(params[2]).toMatch(/Netflix R\$\s55,90 · Spotify R\$\s21,90|Spotify R\$\s21,90 · Netflix R\$\s55,90/);
    expect(params.every((p) => !p.includes('\n'))).toBe(true);

    // Rodar de novo (ou a detecção rodar no meio) não repete o aviso.
    await runRecurringDetection({ db: w.db, now: () => REMIND_AT });
    expect(await runRecurringReminder(deps)).toMatchObject({ reminders: 0 });
    expect(sendTemplate).toHaveBeenCalledTimes(1);
  });

  it('dentro da janela de 24h usa texto livre', async () => {
    const { w, sendText, sendTemplate } = await setup(local('2026-12-06T20:00').toJSDate());
    await runRecurringReminder({ db: w.db, sendText, sendTemplate, now: () => REMIND_AT });
    expect(sendTemplate).not.toHaveBeenCalled();
    expect(sendText).toHaveBeenCalledTimes(1);
    const text = (sendText.mock.calls[0] as unknown as [unknown, string])[1];
    expect(text).toContain('Amanhã (08/12)');
    expect(text).toContain('Netflix');
  });

  it('falha no envio libera para tentar de novo', async () => {
    const { w, sendText } = await setup();
    const failing = vi.fn(async () => ({ ok: false as const, reason: 'error' }));
    expect(await runRecurringReminder({ db: w.db, sendText, sendTemplate: failing as never, now: () => REMIND_AT })).toMatchObject({ failed: 1, reminders: 0 });
    expect(w.recurring.rows.every((r) => r.reminderSentFor === null)).toBe(true);
    const ok = vi.fn(async () => ({ ok: true as const, messageId: 'm1' }));
    expect(await runRecurringReminder({ db: w.db, sendText, sendTemplate: ok, now: () => REMIND_AT })).toMatchObject({ reminders: 2 });
  });

  it('IGNORED não recebe lembrete', async () => {
    const { w, sendText, sendTemplate } = await setup();
    for (const r of w.recurring.rows) r.status = 'IGNORED';
    expect(await runRecurringReminder({ db: w.db, sendText, sendTemplate, now: () => REMIND_AT })).toMatchObject({ reminders: 0 });
    expect(sendTemplate).not.toHaveBeenCalled();
  });

  it('avisa mudança de preço uma única vez', async () => {
    const { w, sendText, sendTemplate } = await setup();
    const netflix = w.recurring.rows.find((r) => r.normDesc === 'netflix')!;
    Object.assign(netflix, { previousAmountCents: 3990, lastAmountCents: 5590, priceChangedAt: local('2026-11-08T12:00').toJSDate(), reminderSentFor: netflix.nextAt });
    const spotify = w.recurring.rows.find((r) => r.normDesc === 'spotify')!;
    spotify.reminderSentFor = spotify.nextAt;

    const deps = { db: w.db, sendText, sendTemplate, now: () => REMIND_AT };
    expect(await runRecurringReminder(deps)).toMatchObject({ priceChanges: 1, reminders: 0 });
    expect(sendTemplate).toHaveBeenCalledWith(expect.anything(), PRICE_CHANGE_TEMPLATE, ['Ana', 'Netflix', expect.stringMatching(/39,90/), expect.stringMatching(/55,90/), 'aumento de 40%']);
    expect(await runRecurringReminder(deps)).toMatchObject({ priceChanges: 0 });
    expect(sendTemplate).toHaveBeenCalledTimes(1);
  });
});

describe('tools listar_recorrentes / ignorar_recorrente', () => {
  async function ctxFor() {
    const { w, mk, addExpenses } = await world();
    const ana = await mk('Ana');
    const bia = await mk('Bia');
    await addExpenses(ana, monthly(['2026-09-08', '2026-10-08', '2026-11-08'], 5590));
    await addExpenses(ana, [entry('2025-12-01', 24000, 'Anuidade cartão'), entry('2026-11-30', 24000, 'Anuidade cartão')]);
    await addExpenses(bia, monthly(['2026-09-15', '2026-10-15', '2026-11-15'], 2190, 'Spotify'));
    await runRecurringDetection({ db: w.db, now: () => DETECT_AT });
    const ctx = (u: User): ToolContext => ({ user: u, db: w.db, now: DateTime.fromJSDate(REMIND_AT, { zone: TZ }), source: 'TEXT', hasAccess: false });
    const reg = createFinanceRegistry();
    const call = async (u: User, name: string, input: unknown) => {
      const res = await reg.execute({ id: 't1', name, input }, ctx(u));
      return { error: !!res.is_error, body: res.is_error ? (res.content as string) : JSON.parse(res.content as string) };
    };
    return { w, ana, bia, call };
  }

  it('a ordem das tools é fixa: recorrentes logo após resumo_periodo (prompt cache)', () => {
    const names = createFinanceRegistry().names();
    // Acrescentadas depois de resumo_periodo, sem reordenar as anteriores.
    expect(names.slice(names.indexOf('resumo_periodo'), names.indexOf('resumo_periodo') + 3)).toEqual(['resumo_periodo', 'listar_recorrentes', 'ignorar_recorrente']);
  });

  it('lista só as do usuário, com total mensal equivalente', async () => {
    const { ana, call } = await ctxFor();
    const { body } = await call(ana, 'listar_recorrentes', {});
    expect(body.recorrentes.map((r: { descricao: string }) => r.descricao).sort()).toEqual(['Anuidade cartão', 'Netflix']);
    expect(body.recorrentes.find((r: { descricao: string }) => r.descricao === 'Netflix')).toMatchObject({ periodicidade: 'mensal', proxima_cobranca: expect.any(String) });
    expect(body.total_mensal_estimado).toMatch(/75,90/); // 55,90 + 240/12
  });

  it('ignora e reativa; não mexe em recorrência de outro usuário', async () => {
    const { w, ana, bia, call } = await ctxFor();
    const netflix = w.recurring.rows.find((r) => r.normDesc === 'netflix')!;
    const spotify = w.recurring.rows.find((r) => r.normDesc === 'spotify')!;

    expect((await call(ana, 'ignorar_recorrente', { id: netflix.id })).body).toHaveProperty('ignorado');
    expect(netflix.status).toBe('IGNORED');
    expect((await call(ana, 'listar_recorrentes', {})).body.recorrentes).toHaveLength(1);
    expect((await call(ana, 'listar_recorrentes', { incluir_ignorados: true })).body.recorrentes).toHaveLength(2);

    await call(ana, 'ignorar_recorrente', { id: netflix.id, ignorar: false });
    expect(netflix.status).toBe('ACTIVE');

    const other = await call(ana, 'ignorar_recorrente', { id: spotify.id });
    expect(other.error).toBe(true);
    expect(spotify.status).toBe('ACTIVE');
    expect((await call(bia, 'listar_recorrentes', {})).body.recorrentes).toHaveLength(1);
  });

  it('entrada inválida vira erro, sem lançar', async () => {
    const { ana, call } = await ctxFor();
    expect((await call(ana, 'ignorar_recorrente', { id: '' })).error).toBe(true);
  });
});
