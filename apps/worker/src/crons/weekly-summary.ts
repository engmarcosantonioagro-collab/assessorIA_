import type { ExpenseCategory, PrismaClient, User } from '@assessoria/db';
import { DateTime } from 'luxon';
import { DEFAULT_TZ } from '../dates.js';
import { familyScope } from '../family/scope.js';
import { categoryLabel } from '../media/messages.js';
import { brl } from '../money.js';
import { isWithinServiceWindow, type Recipient, type SendResult } from '../whatsapp/send.js';

export const WEEKLY_SUMMARY_TEMPLATE = 'resumo_semanal';
/** Domingo, a partir das 19h no fuso do usuário (até 23h59, para recuperar execuções perdidas). */
export const SEND_WEEKDAY = 7;
export const SEND_HOUR = 19;

export interface WeeklySummaryDeps {
  db: Pick<PrismaClient, 'user' | 'expense' | 'goal' | 'household'>;
  sendText: (u: Recipient, text: string) => Promise<SendResult>;
  sendTemplate: (u: Recipient, name: string, params: string[]) => Promise<SendResult>;
  now?: () => Date;
  batchSize?: number;
  log?: { info: (obj: object, msg: string) => void; warn: (obj: object, msg: string) => void };
}

export interface GoalAtRisk {
  category: ExpenseCategory | null;
  limitCents: number;
  spentCents: number;
  /** Percentual do limite já gasto no mês (inteiro). */
  pct: number;
  exceeded: boolean;
}

export interface WeeklySummary {
  weekKey: string;
  /** Segunda a domingo da semana resumida, "dd/MM". */
  from: string;
  to: string;
  totalCents: number;
  previousCents: number;
  top: { category: ExpenseCategory; cents: number }[];
  goalsAtRisk: GoalAtRisk[];
}

type Entry = { amountCents: number; category: ExpenseCategory; paidAt: Date };
type GoalRow = { category: ExpenseCategory | null; monthlyLimitCents: number };

/** Semana ISO no fuso do usuário, ex.: "2026-W49". */
export function weekKey(local: DateTime): string {
  return `${local.weekYear}-W${String(local.weekNumber).padStart(2, '0')}`;
}

function zoneOf(u: Pick<User, 'timezone'>): string {
  return DateTime.local().setZone(u.timezone).isValid ? u.timezone : DEFAULT_TZ;
}

/** Hora de enviar? Domingo, das 19h às 23h59, no fuso do usuário. */
export function isSendTime(local: DateTime): boolean {
  return local.weekday === SEND_WEEKDAY && local.hour >= SEND_HOUR;
}

/**
 * Meta em risco: já passou de 90% do limite, ou passou de 50% e está gastando mais rápido
 * que o mês anda (percentual gasto > percentual do mês decorrido + 10 p.p.).
 */
export function goalRisk(goal: GoalRow, spentCents: number, local: DateTime): GoalAtRisk | null {
  if (goal.monthlyLimitCents <= 0) return null;
  const elapsed = local.day / local.daysInMonth!;
  const ratio = spentCents / goal.monthlyLimitCents;
  if (!(ratio >= 0.9 || (ratio >= 0.5 && ratio > elapsed + 0.1))) return null;
  return {
    category: goal.category,
    limitCents: goal.monthlyLimitCents,
    spentCents,
    pct: Math.floor(ratio * 100),
    exceeded: spentCents > goal.monthlyLimitCents,
  };
}

/** Cálculo puro do resumo (sem banco), a partir dos gastos da semana anterior até agora. */
/** `goalEntries`: gastos que contam para as metas (na família, os não privados de todos); padrão = `entries`. */
export function buildWeeklySummary(entries: Entry[], goals: GoalRow[], local: DateTime, goalEntries: Entry[] = entries): WeeklySummary {
  const weekStart = local.startOf('week');
  const prevStart = weekStart.minus({ weeks: 1 });
  const monthStart = local.startOf('month');
  const inRange = (e: Entry, from: DateTime, to: DateTime) => e.paidAt >= from.toJSDate() && e.paidAt < to.toJSDate();
  const weekEnd = weekStart.plus({ weeks: 1 });

  const week = entries.filter((e) => inRange(e, weekStart, weekEnd));
  const previous = entries.filter((e) => inRange(e, prevStart, weekStart));
  const month = goalEntries.filter((e) => inRange(e, monthStart, weekEnd));
  const sum = (list: Entry[]) => list.reduce((n, e) => n + e.amountCents, 0);

  const byCategory = new Map<ExpenseCategory, number>();
  for (const e of week) byCategory.set(e.category, (byCategory.get(e.category) ?? 0) + e.amountCents);
  const top = [...byCategory.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([category, cents]) => ({ category, cents }));

  const goalsAtRisk = goals
    .map((g) => goalRisk(g, sum(g.category ? month.filter((e) => e.category === g.category) : month), local))
    .filter((g): g is GoalAtRisk => g !== null)
    .sort((a, b) => b.pct - a.pct);

  return {
    weekKey: weekKey(local),
    from: weekStart.toFormat('dd/MM'),
    to: weekStart.plus({ days: 6 }).toFormat('dd/MM'),
    totalCents: sum(week),
    previousCents: sum(previous),
    top,
    goalsAtRisk,
  };
}

// --- Textos (parâmetros de template não podem ter quebra de linha) ---

export function comparisonText(s: Pick<WeeklySummary, 'totalCents' | 'previousCents'>): string {
  if (s.previousCents === 0) return s.totalCents === 0 ? 'igual à semana anterior' : 'sem gastos na semana anterior para comparar';
  const diff = s.totalCents - s.previousCents;
  if (diff === 0) return `igual à semana anterior (${brl(s.previousCents)})`;
  const pct = Math.round((Math.abs(diff) / s.previousCents) * 100);
  const how = diff > 0 ? 'a mais' : 'a menos';
  return `${pct > 0 ? `${pct}%` : brl(Math.abs(diff))} ${how} que a semana anterior (${brl(s.previousCents)})`;
}

export function topText(s: Pick<WeeklySummary, 'top'>): string {
  if (!s.top.length) return 'nenhum gasto registrado';
  return s.top.map((t, i) => `${i + 1}. ${categoryLabel(t.category)} ${brl(t.cents)}`).join(' · ');
}

const goalName = (g: GoalAtRisk) => (g.category ? categoryLabel(g.category) : 'Total do mês');

export function goalsText(s: Pick<WeeklySummary, 'goalsAtRisk'>): string {
  if (!s.goalsAtRisk.length) return 'nenhuma meta em risco';
  return s.goalsAtRisk
    .map((g) =>
      g.exceeded
        ? `${goalName(g)}: limite estourado (${brl(g.spentCents)} de ${brl(g.limitCents)})`
        : `${goalName(g)}: ${g.pct}% de ${brl(g.limitCents)}`,
    )
    .join(' · ');
}

export function firstName(u: Pick<User, 'name'>): string {
  return u.name?.trim().split(/\s+/)[0] || 'tudo bem';
}

/** Parâmetros do template `resumo_semanal`: {{1}} nome, {{2}} total, {{3}} comparação, {{4}} top 3, {{5}} metas. */
export function templateParams(u: Pick<User, 'name'>, s: WeeklySummary): string[] {
  return [firstName(u), brl(s.totalCents), comparisonText(s), topText(s), goalsText(s)];
}

/** Versão em texto livre (dentro da janela de 24h), mais legível que o template. */
export function summaryText(u: Pick<User, 'name'>, s: WeeklySummary): string {
  const lines = [
    `📊 *Resumo da semana* (${s.from} a ${s.to})`,
    '',
    `Oi, ${firstName(u)}! Você gastou *${brl(s.totalCents)}* — ${comparisonText(s)}.`,
  ];
  if (s.top.length) lines.push('', '*Top categorias:*', ...s.top.map((t, i) => `${i + 1}. ${categoryLabel(t.category)} — ${brl(t.cents)}`));
  if (s.goalsAtRisk.length) {
    lines.push(
      '',
      '⚠️ *Metas em risco:*',
      ...s.goalsAtRisk.map((g) =>
        g.exceeded ? `• ${goalName(g)}: estourou (${brl(g.spentCents)} de ${brl(g.limitCents)})` : `• ${goalName(g)}: ${g.pct}% de ${brl(g.limitCents)}`,
      ),
    );
  }
  lines.push('', 'Quer detalhes? Pergunte, por exemplo: _quanto gastei com mercado este mês?_');
  return lines.join('\n');
}

/**
 * Resumo semanal para quem deu opt-in, domingo a partir das 19h no fuso de cada usuário.
 * Roda de hora em hora; idempotente por semana ISO: reserva `weeklySummarySentWeek` com
 * compare-and-set antes de enviar e devolve o valor anterior se o envio falhar.
 * Quem não teve gasto nesta semana nem na anterior não recebe (sem mensagem vazia).
 */
export async function runWeeklySummary(deps: WeeklySummaryDeps): Promise<{ sent: number; failed: number; skipped: number }> {
  const now = deps.now?.() ?? new Date();
  const take = deps.batchSize ?? 500;
  let sent = 0;
  let failed = 0;
  let skipped = 0;
  let cursor: string | undefined;
  const scope = familyScope(deps.db);

  for (;;) {
    const users = await deps.db.user.findMany({
      where: { weeklySummaryOptIn: true, termsAcceptedAt: { not: null }, ...(cursor ? { id: { gt: cursor } } : {}) },
      orderBy: { id: 'asc' },
      take,
    });
    if (!users.length) break;
    cursor = users[users.length - 1]!.id;

    for (const u of users) {
      const local = DateTime.fromJSDate(now, { zone: zoneOf(u) });
      const key = weekKey(local);
      if (!isSendTime(local) || u.weeklySummarySentWeek === key) continue;

      const from = local.startOf('week').minus({ weeks: 1 });
      const monthStart = local.startOf('month');
      const since = (monthStart < from ? monthStart : from).toJSDate();
      const until = local.startOf('week').plus({ weeks: 1 }).toJSDate();
      // Família: totais com os lançamentos visíveis (meus + não privados dos outros); metas da família.
      const [visible, goalScope, ownerId] = await Promise.all([scope.visibleExpenses(u), scope.goalExpenses(u), scope.budgetOwnerId(u)]);
      const select = { amountCents: true, category: true, paidAt: true } as const;
      const [entries, goalEntries, goals] = await Promise.all([
        deps.db.expense.findMany({ where: { AND: [visible, { paidAt: { gte: since, lt: until } }] }, select }),
        deps.db.expense.findMany({ where: { AND: [goalScope, { paidAt: { gte: monthStart.toJSDate(), lt: until } }] }, select }),
        deps.db.goal.findMany({ where: { userId: ownerId, deletedAt: null }, select: { category: true, monthlyLimitCents: true } }),
      ]);
      const summary = buildWeeklySummary(entries, goals, local, goalEntries);
      if (summary.totalCents === 0 && summary.previousCents === 0) {
        skipped++;
        continue;
      }

      // Compare-and-set: só uma instância (ou execução) leva esta semana.
      const { count } = await deps.db.user.updateMany({
        where: { id: u.id, weeklySummarySentWeek: u.weeklySummarySentWeek },
        data: { weeklySummarySentWeek: key },
      });
      if (count === 0) continue;

      const res = isWithinServiceWindow(u.lastInboundAt, now)
        ? await deps.sendText(u, summaryText(u, summary))
        : await deps.sendTemplate(u, WEEKLY_SUMMARY_TEMPLATE, templateParams(u, summary));

      if (res.ok) {
        sent++;
      } else {
        failed++;
        await deps.db.user.updateMany({
          where: { id: u.id, weeklySummarySentWeek: key },
          data: { weeklySummarySentWeek: u.weeklySummarySentWeek },
        });
        deps.log?.warn({ userId: u.id, reason: res.reason }, 'cron: resumo semanal não enviado');
      }
    }
    if (users.length < take) break;
  }

  deps.log?.info({ sent, failed, skipped }, 'cron: resumo semanal');
  return { sent, failed, skipped };
}
