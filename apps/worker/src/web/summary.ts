import type { ExpenseCategory } from '@assessoria/db';
import { DateTime } from 'luxon';
import { goalRisk } from '../crons/weekly-summary.js';

export interface MonthRange {
  month: string;
  start: DateTime;
  end: DateTime;
  /** Referência para o progresso das metas: agora (mês corrente) ou o último dia do mês (passado). */
  reference: DateTime;
}

/** "AAAA-MM" no fuso do usuário; inválido ou ausente → mês corrente. */
export function monthRange(month: string | undefined, now: DateTime): MonthRange {
  const parsed = month && /^\d{4}-\d{2}$/.test(month) ? DateTime.fromFormat(month, 'yyyy-MM', { zone: now.zone }) : null;
  const start = (parsed?.isValid ? parsed : now).startOf('month');
  const end = start.plus({ months: 1 });
  const reference = now < end ? (now < start ? start : now) : end.minus({ milliseconds: 1 });
  return { month: start.toFormat('yyyy-MM'), start, end, reference };
}

type Entry = { amountCents: number; category: ExpenseCategory };
type GoalRow = { id: string; category: ExpenseCategory | null; monthlyLimitCents: number };

export function goalsProgress(goals: GoalRow[], expenses: Entry[], reference: DateTime) {
  return goals.map((g) => {
    const spentCents = expenses.filter((e) => !g.category || e.category === g.category).reduce((n, e) => n + e.amountCents, 0);
    const risk = goalRisk(g, spentCents, reference);
    return {
      id: g.id,
      category: g.category,
      limitCents: g.monthlyLimitCents,
      spentCents,
      pct: g.monthlyLimitCents > 0 ? Math.floor((spentCents / g.monthlyLimitCents) * 100) : 0,
      atRisk: risk !== null,
      exceeded: spentCents > g.monthlyLimitCents,
    };
  });
}

export function byCategory<T extends string>(entries: { amountCents: number; category: T }[]) {
  const map = new Map<T, number>();
  for (const e of entries) map.set(e.category, (map.get(e.category) ?? 0) + e.amountCents);
  return [...map.entries()].sort((a, b) => b[1] - a[1]).map(([category, cents]) => ({ category, cents }));
}
