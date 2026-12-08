import type { PrismaClient, User } from '@assessoria/db';
import { DateTime } from 'luxon';
import { DEFAULT_TZ } from '../dates.js';
import { decrypt } from '../crypto.js';

export type ExportDb = Pick<PrismaClient, 'user' | 'expense' | 'income' | 'goal' | 'recurring' | 'categoryCache' | 'household'>;

export const EXPORT_FORMAT = 'assessoria-financeira/v1';

export interface DocumentFile {
  data: Buffer;
  filename: string;
  /** A Cloud API aceita documentos text/plain; a extensão do arquivo diz o formato. */
  mimeType: string;
  caption?: string;
}

/** Centavos → "1234,56" (sem float, sem "R$"), para planilhas em pt-BR. */
export function centsToDecimal(cents: number): string {
  if (!Number.isInteger(cents)) throw new Error('centsToDecimal espera centavos inteiros');
  const abs = Math.abs(cents);
  return `${cents < 0 ? '-' : ''}${Math.floor(abs / 100)},${String(abs % 100).padStart(2, '0')}`;
}

/**
 * Célula CSV (separador `;`). Neutraliza injeção de fórmula (=, +, -, @ no início viram texto)
 * e usa aspas quando há separador, aspas ou quebra de linha.
 */
export function csvCell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return '';
  let s = typeof value === 'boolean' ? (value ? 'sim' : 'não') : String(value);
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[;"\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

/**
 * Exportação dos dados do usuário (LGPD, portabilidade): JSON completo + CSV dos lançamentos ativos.
 * Só dados do próprio usuário: lançamentos de outros membros da família ficam de fora.
 * Tudo em memória — nada é gravado em disco.
 */
export async function buildExport(db: ExportDb, userId: string, nowDate: Date): Promise<{ json: DocumentFile; csv: DocumentFile; counts: { gastos: number; receitas: number } }> {
  const u = (await db.user.findUnique({ where: { id: userId } })) as User | null;
  if (!u) throw new Error('usuário não encontrado');
  const zone = DateTime.local().setZone(u.timezone).isValid ? u.timezone : DEFAULT_TZ;
  const localDay = (d: Date) => DateTime.fromJSDate(d, { zone }).toISODate()!;

  const [expenses, incomes, goals, recurrings, categories, household] = await Promise.all([
    db.expense.findMany({ where: { userId }, orderBy: { paidAt: 'asc' } }),
    db.income.findMany({ where: { userId }, orderBy: { receivedAt: 'asc' } }),
    db.goal.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } }),
    db.recurring.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } }),
    db.categoryCache.findMany({ where: { userId } }),
    u.householdId ? db.household.findFirst({ where: { id: u.householdId, deletedAt: null } }) : null,
  ]);
  const members = household ? await db.user.count({ where: { householdId: household.id } }) : 0;

  const data = {
    formato: EXPORT_FORMAT,
    gerado_em: nowDate.toISOString(),
    observacao: 'Valores em centavos (inteiros) e datas em UTC; "data" é o dia no seu fuso horário.',
    conta: {
      id: u.id,
      nome: u.name,
      telefone: decrypt(u.phoneEnc),
      fuso_horario: u.timezone,
      criada_em: iso(u.createdAt),
      termos: { versao: u.termsVersion, aceitos_em: iso(u.termsAcceptedAt) },
      resumo_semanal: u.weeklySummaryOptIn,
      plano: u.plan,
      status_assinatura: u.subscriptionStatus,
      teste_gratis_ate: iso(u.trialEndsAt),
      periodo_pago_ate: iso(u.currentPeriodEnd),
    },
    familia: household
      ? { papel: household.ownerId === u.id ? 'administrador' : 'membro', desde: iso(u.householdJoinedAt), membros: members }
      : null,
    gastos: expenses.map((e) => ({
      id: e.id,
      data: localDay(e.paidAt),
      momento: iso(e.paidAt),
      valor_centavos: e.amountCents,
      categoria: e.category,
      descricao: e.description,
      privado: e.private,
      origem: e.source,
      criado_em: iso(e.createdAt),
      excluido_em: iso(e.deletedAt),
    })),
    receitas: incomes.map((i) => ({
      id: i.id,
      data: localDay(i.receivedAt),
      momento: iso(i.receivedAt),
      valor_centavos: i.amountCents,
      categoria: i.category,
      descricao: i.description,
      privado: i.private,
      origem: i.source,
      criado_em: iso(i.createdAt),
      excluido_em: iso(i.deletedAt),
    })),
    metas: goals.map((g) => ({
      id: g.id,
      categoria: g.category,
      limite_mensal_centavos: g.monthlyLimitCents,
      criada_em: iso(g.createdAt),
      excluida_em: iso(g.deletedAt),
    })),
    recorrentes: recurrings.map((r) => ({
      id: r.id,
      descricao: r.description,
      categoria: r.category,
      periodo_dias: r.periodDays,
      valor_centavos: r.lastAmountCents,
      valor_tipico_centavos: r.amountCents,
      ocorrencias: r.occurrences,
      ultima_cobranca: iso(r.lastSeenAt),
      proxima_cobranca: iso(r.nextAt),
      status: r.status,
    })),
    categorias_aprendidas: categories.map((c) => ({ tipo: c.kind, descricao_normalizada: c.normDesc, categoria: c.category })),
  };

  type Line = { tipo: string; when: Date; amount: number; category: string; description: string; private: boolean; source: string };
  const lines: Line[] = [
    ...expenses.filter((e) => !e.deletedAt).map((e) => ({ tipo: 'gasto', when: e.paidAt, amount: e.amountCents, category: e.category, description: e.description, private: e.private, source: e.source })),
    ...incomes.filter((i) => !i.deletedAt).map((i) => ({ tipo: 'receita', when: i.receivedAt, amount: i.amountCents, category: i.category, description: i.description, private: i.private, source: i.source })),
  ].sort((a, b) => a.when.getTime() - b.when.getTime());
  const header = ['tipo', 'data', 'valor', 'categoria', 'descricao', 'privado', 'origem'];
  const csv = [
    header.join(';'),
    ...lines.map((l) => [l.tipo, localDay(l.when), centsToDecimal(l.amount), l.category, l.description, l.private, l.source].map(csvCell).join(';')),
  ].join('\r\n');

  const day = DateTime.fromJSDate(nowDate, { zone }).toISODate();
  return {
    json: {
      data: Buffer.from(JSON.stringify(data, null, 2), 'utf8'),
      filename: `meus-dados-${day}.json`,
      mimeType: 'text/plain',
      caption: '📦 Seus dados completos (JSON).',
    },
    csv: {
      // BOM: o Excel abre acentos corretamente.
      data: Buffer.from(`﻿${csv}\r\n`, 'utf8'),
      filename: `lancamentos-${day}.csv`,
      mimeType: 'text/plain',
      caption: '📊 Lançamentos para planilha (CSV separado por ponto e vírgula).',
    },
    counts: { gastos: expenses.filter((e) => !e.deletedAt).length, receitas: incomes.filter((i) => !i.deletedAt).length },
  };
}
