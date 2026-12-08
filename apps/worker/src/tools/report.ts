import { DateTime } from 'luxon';
import { z } from 'zod';
import { isMonth, monthLabel } from '../report/data.js';
import { reportFilename } from '../report/send.js';
import { defineTool, ToolError } from './registry.js';

export const relatorioPdf = defineTool({
  name: 'relatorio_pdf',
  premium: true,
  description:
    'Gera o relatório mensal em PDF (totais, gastos por categoria, metas, maiores gastos, recorrentes) e ENVIA o arquivo ' +
    'no chat. Use quando o usuário pedir "relatório", "PDF" ou "relatório de novembro". Sem mês, usa o mês anterior ' +
    '(fechado); para o mês atual, passe o mês atual (sai parcial). Depois, só confirme o envio em uma linha.',
  schema: z.strictObject({
    mes: z.string().optional().describe('Mês no formato AAAA-MM, no fuso do usuário. Omitido = mês anterior.'),
  }),
  async run(input, ctx) {
    if (!ctx.report) throw new ToolError('O relatório em PDF está indisponível no momento. Peça para o usuário tentar mais tarde.');
    const month = input.mes ?? ctx.now.minus({ months: 1 }).toFormat('yyyy-MM');
    if (!isMonth(month)) throw new ToolError('Mês inválido: use o formato AAAA-MM (ex.: 2026-11).');
    const start = DateTime.fromFormat(month, 'yyyy-MM', { zone: ctx.now.zone });
    if (start > ctx.now) throw new ToolError(`${monthLabel(month)} ainda não começou.`);
    const res = await ctx.report.send(ctx.user, month);
    if (!res.ok && res.reason === 'empty') throw new ToolError(`Não há lançamentos em ${monthLabel(month).toLowerCase()}; nada para colocar no relatório.`);
    if (!res.ok) throw new ToolError('Não consegui enviar o PDF agora. Peça para o usuário tentar de novo em instantes.');
    return {
      enviado: true,
      mes: monthLabel(month),
      arquivo: reportFilename(month),
      parcial: res.data.partial,
      observacao: 'O PDF já foi enviado no chat. Não repita o conteúdo; confirme o envio em uma linha.',
    };
  },
});

export const configRelatorio = defineTool({
  name: 'config_relatorio',
  description:
    'Liga ou desliga o envio automático do relatório mensal em PDF (todo dia 1, às 8h, com o mês anterior). ' +
    'Use quando o usuário pedir para parar de receber ou voltar a receber o relatório mensal.',
  schema: z.strictObject({
    automatico: z.boolean().describe('true = receber todo dia 1; false = não enviar automaticamente.'),
  }),
  async run(input, ctx) {
    await ctx.db.user.update({ where: { id: ctx.user.id }, data: { monthlyReportEnabled: input.automatico } });
    return {
      relatorio_automatico: input.automatico ? 'ligado' : 'desligado',
      ...(input.automatico && !ctx.hasAccess ? { observacao: 'O envio automático é do plano Pro: só chega enquanto houver assinatura ativa.' } : {}),
    };
  },
});
