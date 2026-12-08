import type { PrismaClient, User } from '@assessoria/db';
import { DateTime } from 'luxon';
import { DEFAULT_TZ } from '../dates.js';
import type { FamilyScope } from '../family/scope.js';
import { monthlyEquivalent } from '../recurring/detect.js';
import { byCategory, goalsProgress, monthRange } from '../web/summary.js';

export type ReportDb = Pick<PrismaClient, 'user' | 'expense' | 'income' | 'goal' | 'recurring' | 'household'>;

export const EXPENSE_LABELS: Record<string, string> = {
  ALIMENTACAO: 'Alimentação', MERCADO: 'Mercado', TRANSPORTE: 'Transporte', MORADIA: 'Moradia', CONTAS: 'Contas',
  SAUDE: 'Saúde', EDUCACAO: 'Educação', LAZER: 'Lazer', VESTUARIO: 'Vestuário', ASSINATURAS: 'Assinaturas',
  CUIDADOS_PESSOAIS: 'Cuidados pessoais', PETS: 'Pets', VIAGEM: 'Viagem', PRESENTES: 'Presentes',
  IMPOSTOS_TAXAS: 'Impostos e taxas', OUTROS: 'Outros',
};
export const INCOME_LABELS: Record<string, string> = {
  SALARIO: 'Salário', FREELA: 'Freela', VENDAS: 'Vendas', RENDIMENTOS: 'Rendimentos', REEMBOLSO: 'Reembolso', PRESENTE: 'Presente', OUTROS: 'Outros',
};
const PERIOD_LABEL: Record<number, string> = { 7: 'semanal', 30: 'mensal', 365: 'anual' };

/** "2026-11" → "Novembro de 2026". */
export function monthLabel(month: string): string {
  const s = DateTime.fromFormat(month, 'yyyy-MM', { locale: 'pt-BR' }).toFormat("LLLL 'de' yyyy");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Mês fechado anterior ao `now` (no fuso dado), "AAAA-MM". */
export function previousMonth(now: Date, zone: string): string {
  return DateTime.fromJSDate(now, { zone }).minus({ months: 1 }).toFormat('yyyy-MM');
}

export const isMonth = (m: string) => /^\d{4}-(0[1-9]|1[0-2])$/.test(m);

export interface ReportData {
  month: string;
  monthLabel: string;
  /** Mês ainda em andamento (relatório parcial). */
  partial: boolean;
  userName: string | null;
  generatedAt: string;
  /** Inclui lançamentos não privados de outros membros. */
  familyMembers: number | null;
  expenseCents: number;
  incomeCents: number;
  balanceCents: number;
  previousExpenseCents: number;
  expenseCount: number;
  incomeCount: number;
  expensesByCategory: { label: string; cents: number; pct: number }[];
  incomesByCategory: { label: string; cents: number; pct: number }[];
  goals: { label: string; limitCents: number; spentCents: number; pct: number; status: 'ok' | 'warning' | 'exceeded' }[];
  topExpenses: { day: string; description: string; category: string; cents: number; author: string | null }[];
  recurrings: { description: string; period: string; cents: number; monthlyCents: number }[];
  recurringMonthlyCents: number;
}

const pctOf = (part: number, total: number) => (total > 0 ? Math.round((part / total) * 100) : 0);

/**
 * Dados do relatório de um mês (no fuso do usuário). Mesmo escopo do resumo e do painel:
 * lançamentos visíveis (meus + não privados da família) e metas da família (sem privados).
 * Recorrentes são só do próprio usuário.
 */
export async function reportData(deps: { db: ReportDb; scope?: FamilyScope }, u: User, month: string, nowDate: Date): Promise<ReportData> {
  const zone = DateTime.local().setZone(u.timezone).isValid ? u.timezone : DEFAULT_TZ;
  const now = DateTime.fromJSDate(nowDate, { zone });
  const range = monthRange(month, now);
  const prev = monthRange(range.start.minus({ months: 1 }).toFormat('yyyy-MM'), range.reference);
  const span = (r: typeof range) => ({ gte: r.start.toJSDate(), lt: r.end.toJSDate() });
  const { db, scope } = deps;

  const [expScope, incScope, goalScope, ownerId, members] = await Promise.all([
    scope ? scope.visibleExpenses(u) : { userId: u.id, deletedAt: null },
    scope ? scope.visibleIncomes(u) : { userId: u.id, deletedAt: null },
    scope ? scope.goalExpenses(u) : { userId: u.id, deletedAt: null, private: false },
    scope ? scope.budgetOwnerId(u) : u.id,
    scope ? scope.members(u) : [],
  ]);
  const [expenses, incomes, previous, goalRows, goalEntries, recurrings] = await Promise.all([
    db.expense.findMany({ where: { AND: [expScope, { paidAt: span(range) }] }, select: { amountCents: true, category: true, description: true, paidAt: true, userId: true } }),
    db.income.findMany({ where: { AND: [incScope, { receivedAt: span(range) }] }, select: { amountCents: true, category: true } }),
    db.expense.findMany({ where: { AND: [expScope, { paidAt: span(prev) }] }, select: { amountCents: true } }),
    db.goal.findMany({ where: { userId: ownerId, deletedAt: null }, select: { id: true, category: true, monthlyLimitCents: true } }),
    db.expense.findMany({ where: { AND: [goalScope, { paidAt: span(range) }] }, select: { amountCents: true, category: true } }),
    db.recurring.findMany({ where: { userId: u.id, status: 'ACTIVE' }, orderBy: { lastAmountCents: 'desc' } }),
  ]);

  const sum = (l: { amountCents: number }[]) => l.reduce((n, e) => n + e.amountCents, 0);
  const expenseCents = sum(expenses);
  const incomeCents = sum(incomes);
  const names = new Map(members.filter((m) => m.id !== u.id).map((m) => [m.id, m.name?.split(/\s+/)[0] ?? 'Família']));

  const recurringRows = recurrings.map((r) => ({
    description: r.description,
    period: PERIOD_LABEL[r.periodDays] ?? `${r.periodDays} dias`,
    cents: r.lastAmountCents,
    monthlyCents: monthlyEquivalent(r.lastAmountCents, r.periodDays),
  }));

  return {
    month: range.month,
    monthLabel: monthLabel(range.month),
    partial: now < range.end,
    userName: u.name,
    generatedAt: now.toFormat("dd/MM/yyyy 'às' HH:mm"),
    familyMembers: members.length > 1 ? members.length : null,
    expenseCents,
    incomeCents,
    balanceCents: incomeCents - expenseCents,
    previousExpenseCents: sum(previous),
    expenseCount: expenses.length,
    incomeCount: incomes.length,
    expensesByCategory: byCategory(expenses).map((c) => ({ label: EXPENSE_LABELS[c.category] ?? c.category, cents: c.cents, pct: pctOf(c.cents, expenseCents) })),
    incomesByCategory: byCategory(incomes).map((c) => ({ label: INCOME_LABELS[c.category] ?? c.category, cents: c.cents, pct: pctOf(c.cents, incomeCents) })),
    goals: goalsProgress(goalRows, goalEntries, range.reference).map((g) => ({
      label: g.category ? (EXPENSE_LABELS[g.category] ?? g.category) : 'Total do mês',
      limitCents: g.limitCents,
      spentCents: g.spentCents,
      pct: g.pct,
      status: g.exceeded ? 'exceeded' : g.atRisk ? 'warning' : 'ok',
    })),
    topExpenses: [...expenses]
      .sort((a, b) => b.amountCents - a.amountCents || a.paidAt.getTime() - b.paidAt.getTime())
      .slice(0, 5)
      .map((e) => ({
        day: DateTime.fromJSDate(e.paidAt, { zone }).toFormat('dd/MM'),
        description: e.description,
        category: EXPENSE_LABELS[e.category] ?? e.category,
        cents: e.amountCents,
        author: names.get(e.userId) ?? null,
      })),
    recurrings: recurringRows,
    recurringMonthlyCents: recurringRows.reduce((n, r) => n + r.monthlyCents, 0),
  };
}

export const isEmptyReport = (d: ReportData) => d.expenseCount === 0 && d.incomeCount === 0;
