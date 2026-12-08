import type { ExpenseCategory, PrismaClient, Recurring } from '@assessoria/db';
import { DateTime } from 'luxon';
import { DEFAULT_TZ } from '../dates.js';
import { normDesc } from '../import/normalize.js';

export type Period = 7 | 30 | 365;

interface PeriodRule {
  days: Period;
  /** Intervalo aceito entre cobranças, em dias (tolerância para meses de 28–31 dias e atrasos). */
  min: number;
  max: number;
  /** Ocorrências mínimas para considerar recorrente. */
  minOccurrences: number;
  /** Quantas ocorrências recentes analisar (o padrão atual importa mais que o histórico). */
  window: number;
  /** Depois da data prevista, quantos dias esperar antes de considerar que parou de cobrar. */
  graceDays: number;
}

export const PERIODS: PeriodRule[] = [
  { days: 7, min: 6, max: 8, minOccurrences: 4, window: 8, graceDays: 4 },
  { days: 30, min: 25, max: 35, minOccurrences: 3, window: 12, graceDays: 10 },
  { days: 365, min: 350, max: 380, minOccurrences: 2, window: 3, graceDays: 30 },
];

/** Fração mínima de intervalos dentro da tolerância e de valores perto da mediana. */
const MIN_REGULAR = 0.75;
/** Valor "estável": até 25% de distância da mediana. */
const STABLE_TOLERANCE = 0.25;
/** Aviso de preço acima de 10%. */
export const PRICE_CHANGE_THRESHOLD = 0.1;
/** Janela de lançamentos lidos (um ano + folga para a recorrência anual). */
const LOOKBACK_DAYS = 400;

export function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : Math.round((s[mid - 1]! + s[mid]!) / 2);
}

/** Custo mensal equivalente, em centavos (semanal × 52/12; anual ÷ 12). */
export function monthlyEquivalent(amountCents: number, periodDays: number): number {
  if (periodDays === 7) return Math.round((amountCents * 52) / 12);
  if (periodDays === 365) return Math.round(amountCents / 12);
  return amountCents;
}

/** Mudança de preço relevante (> 10%)? `pct` inteiro, positivo = aumento. */
export function checkPriceChange(previousCents: number, currentCents: number): { pct: number; increased: boolean } | null {
  if (previousCents <= 0) return null;
  const ratio = (currentCents - previousCents) / previousCents;
  if (Math.abs(ratio) <= PRICE_CHANGE_THRESHOLD) return null;
  return { pct: Math.round(ratio * 100), increased: ratio > 0 };
}

export function nextOccurrence(last: DateTime, period: Period): DateTime {
  const next = period === 7 ? last.plus({ days: 7 }) : period === 30 ? last.plus({ months: 1 }) : last.plus({ years: 1 });
  return next.set({ hour: 12, minute: 0, second: 0, millisecond: 0 });
}

export interface Entry {
  amountCents: number;
  category: ExpenseCategory;
  description: string;
  paidAt: Date;
}

export interface Candidate {
  normDesc: string;
  description: string;
  category: ExpenseCategory;
  periodDays: Period;
  amountCents: number;
  lastAmountCents: number;
  occurrences: number;
  lastSeen: DateTime;
  next: DateTime;
}

const nearMedian = (values: number[]) => {
  const m = median(values);
  return values.filter((v) => Math.abs(v - m) <= m * STABLE_TOLERANCE).length / values.length >= MIN_REGULAR;
};

/**
 * Valor típico (mediana) se os valores forem estáveis. Aceita UMA mudança de patamar (reajuste):
 * prefixo estável + sufixo estável no valor novo; aí o típico é a mediana do patamar atual.
 */
export function typicalAmount(amounts: number[]): number | null {
  if (nearMedian(amounts)) return median(amounts);
  const last = amounts.at(-1)!;
  let i = amounts.length - 1;
  while (i > 0 && Math.abs(amounts[i - 1]! - last) <= last * STABLE_TOLERANCE) i--;
  const before = amounts.slice(0, i);
  const after = amounts.slice(i);
  if (before.length && nearMedian(before) && after.every((a) => Math.abs(a - median(after)) <= median(after) * STABLE_TOLERANCE)) {
    return median(after);
  }
  return null;
}

/** Análise pura de uma série de lançamentos com a mesma descrição normalizada. */
export function analyzeSeries(key: string, entries: Entry[], zone: string): Candidate | null {
  // Um lançamento por dia (o mais recente): duplicatas no mesmo dia não são outra cobrança.
  const byDay = new Map<string, Entry & { day: DateTime }>();
  for (const e of entries) {
    const day = DateTime.fromJSDate(e.paidAt, { zone }).startOf('day');
    const k = day.toISODate()!;
    const prev = byDay.get(k);
    if (!prev || prev.paidAt < e.paidAt) byDay.set(k, { ...e, day });
  }
  const all = [...byDay.values()].sort((a, b) => a.day.toMillis() - b.day.toMillis());

  for (const rule of PERIODS) {
    const series = all.slice(-rule.window);
    if (series.length < rule.minOccurrences) continue;
    const gaps = series.slice(1).map((e, i) => Math.round(e.day.diff(series[i]!.day, 'days').days));
    const regular = gaps.filter((g) => g >= rule.min && g <= rule.max).length;
    if (regular / gaps.length < MIN_REGULAR) continue;
    const mid = median(gaps);
    if (mid < rule.min || mid > rule.max) continue;

    const typical = typicalAmount(series.map((e) => e.amountCents));
    if (typical === null) continue;

    const last = series.at(-1)!;
    return {
      normDesc: key,
      description: last.description,
      category: last.category,
      periodDays: rule.days,
      amountCents: typical,
      lastAmountCents: last.amountCents,
      occurrences: series.length,
      lastSeen: last.day,
      next: nextOccurrence(last.day, rule.days),
    };
  }
  return null;
}

export function graceDaysOf(periodDays: number): number {
  return PERIODS.find((p) => p.days === periodDays)?.graceDays ?? 10;
}

export type RecurringDb = Pick<PrismaClient, 'user' | 'expense' | 'recurring'>;

export interface DetectResult {
  created: number;
  updated: number;
  stopped: number;
  priceChanges: number;
}

/**
 * Detecta gastos recorrentes do usuário (só os próprios lançamentos) e sincroniza a tabela:
 * - cria/atualiza séries com período 7/30/365 dias e valor estável (mediana);
 * - nunca mexe nas marcadas como IGNORED;
 * - marca STOPPED o que passou da data prevista + tolerância sem nova cobrança;
 * - registra mudança de preço > 10% numa cobrança nova (o aviso sai no cron das 09:00).
 */
export async function detectRecurring(userId: string, deps: { db: RecurringDb; now?: () => Date }): Promise<DetectResult> {
  const nowDate = deps.now?.() ?? new Date();
  const user = await deps.db.user.findUnique({ where: { id: userId } });
  const zone = user && DateTime.local().setZone(user.timezone).isValid ? user.timezone : DEFAULT_TZ;
  const now = DateTime.fromJSDate(nowDate, { zone });

  const [expenses, existing] = await Promise.all([
    deps.db.expense.findMany({
      where: { userId, deletedAt: null, paidAt: { gte: now.minus({ days: LOOKBACK_DAYS }).toJSDate(), lte: nowDate } },
      select: { amountCents: true, category: true, description: true, paidAt: true },
    }),
    deps.db.recurring.findMany({ where: { userId } }),
  ]);
  const byKey = new Map(existing.map((r) => [r.normDesc, r]));

  const groups = new Map<string, Entry[]>();
  for (const e of expenses) {
    const key = normDesc(e.description);
    if (!key) continue;
    groups.set(key, [...(groups.get(key) ?? []), e]);
  }

  const result: DetectResult = { created: 0, updated: 0, stopped: 0, priceChanges: 0 };
  const seen = new Set<string>();

  for (const [key, entries] of groups) {
    const c = analyzeSeries(key, entries, zone);
    if (!c) continue;
    seen.add(key);
    const prev = byKey.get(key);
    if (prev?.status === 'IGNORED') continue;
    // Parou de cobrar mesmo com o padrão no histórico.
    const stoppedNow = now > c.next.plus({ days: graceDaysOf(c.periodDays) });

    const data = {
      description: c.description.slice(0, 120),
      category: c.category,
      periodDays: c.periodDays,
      amountCents: c.amountCents,
      lastAmountCents: c.lastAmountCents,
      occurrences: c.occurrences,
      lastSeenAt: c.lastSeen.set({ hour: 12 }).toJSDate(),
      nextAt: c.next.toJSDate(),
      status: stoppedNow ? ('STOPPED' as const) : ('ACTIVE' as const),
    };

    if (!prev) {
      if (stoppedNow) continue;
      await deps.db.recurring.create({ data: { userId, normDesc: key, ...data } });
      result.created++;
      continue;
    }

    // Cobrança nova desde a última detecção, com preço diferente do valor típico anterior.
    const isNewCharge = data.lastSeenAt.getTime() > prev.lastSeenAt.getTime();
    const change = isNewCharge ? checkPriceChange(prev.lastAmountCents, c.lastAmountCents) : null;
    await deps.db.recurring.update({
      where: { id: prev.id },
      data: {
        ...data,
        ...(change ? { previousAmountCents: prev.lastAmountCents, priceChangedAt: data.lastSeenAt, priceChangeNotifiedAt: null } : {}),
      },
    });
    if (change && !stoppedNow) result.priceChanges++;
    if (stoppedNow && prev.status !== 'STOPPED') result.stopped++;
    else result.updated++;
  }

  // Séries que não fecham mais o padrão (ex.: lançamentos apagados) e já passaram da data: param.
  for (const r of existing) {
    if (seen.has(r.normDesc) || r.status !== 'ACTIVE') continue;
    if (now > DateTime.fromJSDate(r.nextAt, { zone }).plus({ days: graceDaysOf(r.periodDays) })) {
      await deps.db.recurring.update({ where: { id: r.id }, data: { status: 'STOPPED' } });
      result.stopped++;
    }
  }
  return result;
}

export type { Recurring };
