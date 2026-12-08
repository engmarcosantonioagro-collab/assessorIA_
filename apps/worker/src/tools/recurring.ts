import { z } from 'zod';
import { formatDay } from '../dates.js';
import { brl } from '../money.js';
import { monthlyEquivalent } from '../recurring/detect.js';
import { defineTool, ToolError, type ToolContext } from './registry.js';

const PERIOD_LABEL: Record<number, string> = { 7: 'semanal', 30: 'mensal', 365: 'anual' };

type Row = {
  id: string;
  description: string;
  category: string;
  periodDays: number;
  amountCents: number;
  lastAmountCents: number;
  nextAt: Date;
  status: string;
  previousAmountCents: number | null;
  priceChangedAt: Date | null;
};

function view(r: Row, ctx: ToolContext) {
  return {
    id: r.id,
    descricao: r.description,
    categoria: r.category,
    periodicidade: PERIOD_LABEL[r.periodDays] ?? `a cada ${r.periodDays} dias`,
    valor: brl(r.lastAmountCents),
    equivalente_mensal: brl(monthlyEquivalent(r.lastAmountCents, r.periodDays)),
    ...(r.status === 'ACTIVE' ? { proxima_cobranca: formatDay(r.nextAt, ctx.now.zone) } : {}),
    ...(r.status === 'IGNORED' ? { ignorado: true } : {}),
    ...(r.previousAmountCents !== null && r.priceChangedAt
      ? { mudanca_de_preco: `${brl(r.previousAmountCents)} → ${brl(r.lastAmountCents)} em ${formatDay(r.priceChangedAt, ctx.now.zone)}` }
      : {}),
  };
}

export const listarRecorrentes = defineTool({
  name: 'listar_recorrentes',
  description:
    'Lista as cobranças recorrentes detectadas automaticamente nos gastos do usuário (assinaturas, mensalidades, ' +
    'anuidades), com valor, periodicidade, próxima cobrança, equivalente mensal e mudanças de preço. ' +
    'Use para "quais assinaturas eu tenho?", "quanto pago por mês de recorrentes?" ou antes de ignorar_recorrente.',
  schema: z.strictObject({
    incluir_ignorados: z.boolean().default(false).describe('Se true, inclui também os que o usuário pediu para ignorar.'),
  }),
  async run(input, ctx) {
    const rows = await ctx.db.recurring.findMany({
      where: { userId: ctx.user.id, status: { in: input.incluir_ignorados ? ['ACTIVE', 'IGNORED'] : ['ACTIVE'] } },
      orderBy: { nextAt: 'asc' },
    });
    const active = rows.filter((r) => r.status === 'ACTIVE');
    const totalMensal = active.reduce((s, r) => s + monthlyEquivalent(r.lastAmountCents, r.periodDays), 0);
    return {
      recorrentes: rows.map((r) => view(r, ctx)),
      total_mensal_estimado: brl(totalMensal),
      ...(rows.length === 0
        ? { observacao: 'Nenhuma cobrança recorrente detectada ainda. A detecção usa os gastos registrados (precisa de algumas repetições).' }
        : {}),
    };
  },
});

export const ignorarRecorrente = defineTool({
  name: 'ignorar_recorrente',
  description:
    'Marca uma cobrança recorrente como ignorada (para de aparecer na lista e de gerar lembretes) ou volta a acompanhá-la. ' +
    'Use quando o usuário disser que algo não é recorrente ou que não quer mais avisos. Obtenha o ID em listar_recorrentes.',
  schema: z.strictObject({
    id: z.string().min(1).describe('ID da recorrência (de listar_recorrentes).'),
    ignorar: z.boolean().default(true).describe('true = ignorar; false = voltar a acompanhar.'),
  }),
  async run(input, ctx) {
    const found = await ctx.db.recurring.findFirst({ where: { id: input.id, userId: ctx.user.id } });
    if (!found) throw new ToolError('Recorrência não encontrada. Chame listar_recorrentes (com incluir_ignorados=true) para ver os IDs.');
    if (!input.ignorar && found.status === 'STOPPED') {
      throw new ToolError('Essa cobrança parou de aparecer nos gastos; ela volta a ser acompanhada sozinha se for cobrada de novo.');
    }
    const status = input.ignorar ? 'IGNORED' : 'ACTIVE';
    const updated = await ctx.db.recurring.update({ where: { id: found.id }, data: { status } });
    return { [input.ignorar ? 'ignorado' : 'reativado']: view(updated, ctx) };
  },
});
