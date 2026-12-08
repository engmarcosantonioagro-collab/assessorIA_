import { ExpenseCategory, IncomeCategory, type Prisma } from '@assessoria/db';
import { z } from 'zod';
import { dayRange, entryInstant, formatDay } from '../dates.js';
import { brl } from '../money.js';
import { defineTool, ToolError, ToolRegistry, type ToolContext } from './registry.js';
import { ignorarRecorrente, listarRecorrentes } from './recurring.js';
import { configRelatorio, relatorioPdf } from './report.js';

const EXPENSE_CATEGORIES = Object.values(ExpenseCategory);
const INCOME_CATEGORIES = Object.values(IncomeCategory);

const Data = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'use o formato AAAA-MM-DD')
  .describe('Data no formato AAAA-MM-DD, no fuso do usuário.');
const ValorCentavos = z
  .number()
  .int('valor deve ser inteiro em centavos')
  .positive('valor deve ser maior que zero')
  .max(100_000_000_00, 'valor alto demais')
  .describe('Valor em CENTAVOS (inteiro). Ex.: R$ 52,30 → 5230; R$ 18 → 1800.');
const Descricao = z.string().trim().min(1).max(120).describe('Descrição curta, como o usuário falou. Ex.: "mercado", "uber".');
const Privado = z.boolean().describe('Se true, não aparece para outros membros da família.');
const Tipo = z.enum(['gasto', 'receita']);
const Id = z.string().min(1).describe('ID do lançamento (obtido em listar_gastos ou no retorno do registro).');

/** Lançamentos visíveis: os meus + os não privados da família (sem família: só os meus). */
async function visibleExpenses(ctx: ToolContext): Promise<Prisma.ExpenseWhereInput> {
  return ctx.family ? ctx.family.visibleExpenses(ctx.user) : { userId: ctx.user.id, deletedAt: null };
}
async function visibleIncomes(ctx: ToolContext): Promise<Prisma.IncomeWhereInput> {
  return ctx.family ? ctx.family.visibleIncomes(ctx.user) : { userId: ctx.user.id, deletedAt: null };
}
/** Nome de quem registrou, quando não é o próprio usuário. */
async function authorNames(ctx: ToolContext): Promise<Map<string, string>> {
  if (!ctx.family) return new Map();
  const members = await ctx.family.members(ctx.user);
  return new Map(members.filter((m) => m.id !== ctx.user.id).map((m) => [m.id, m.name ?? 'outro membro']));
}

function day(d: Date, ctx: ToolContext) {
  return formatDay(d, ctx.now.zone);
}

function expenseView(e: { id: string; amountCents: number; category: string; description: string; paidAt: Date; private: boolean }, ctx: ToolContext) {
  return { id: e.id, tipo: 'gasto', valor: brl(e.amountCents), valor_centavos: e.amountCents, categoria: e.category, descricao: e.description, data: day(e.paidAt, ctx), privado: e.private };
}

function incomeView(i: { id: string; amountCents: number; category: string; description: string; receivedAt: Date; private: boolean }, ctx: ToolContext) {
  return { id: i.id, tipo: 'receita', valor: brl(i.amountCents), valor_centavos: i.amountCents, categoria: i.category, descricao: i.description, data: day(i.receivedAt, ctx), privado: i.private };
}

export const registrarGasto = defineTool({
  name: 'registrar_gasto',
  description:
    'Registra um gasto (despesa) do usuário. Use quando ele informar algo que pagou/comprou. ' +
    'Só chame quando souber o valor; se faltar o valor, pergunte. Escolha a categoria mais próxima; na dúvida use OUTROS.',
  schema: z.strictObject({
    valor_centavos: ValorCentavos,
    categoria: z.enum(ExpenseCategory),
    descricao: Descricao,
    data: Data.optional().describe('Data do gasto (AAAA-MM-DD). Omita se foi hoje.'),
    privado: Privado.optional(),
  }),
  async run(input, ctx) {
    const e = await ctx.db.expense.create({
      data: {
        userId: ctx.user.id,
        amountCents: input.valor_centavos,
        category: input.categoria,
        description: input.descricao,
        paidAt: entryInstant(input.data, ctx.now),
        source: ctx.source,
        private: input.privado ?? false,
      },
    });
    return { registrado: expenseView(e, ctx) };
  },
});

export const registrarReceita = defineTool({
  name: 'registrar_receita',
  description:
    'Registra uma receita (dinheiro que entrou): salário, freela, venda, rendimento, reembolso etc. ' +
    'Só chame quando souber o valor; se faltar, pergunte.',
  schema: z.strictObject({
    valor_centavos: ValorCentavos,
    categoria: z.enum(IncomeCategory),
    descricao: Descricao,
    data: Data.optional().describe('Data do recebimento (AAAA-MM-DD). Omita se foi hoje.'),
    privado: Privado.optional(),
  }),
  async run(input, ctx) {
    const i = await ctx.db.income.create({
      data: {
        userId: ctx.user.id,
        amountCents: input.valor_centavos,
        category: input.categoria,
        description: input.descricao,
        receivedAt: entryInstant(input.data, ctx.now),
        source: ctx.source,
        private: input.privado ?? false,
      },
    });
    return { registrado: incomeView(i, ctx) };
  },
});

const OTHER_MEMBER = 'Esse lançamento foi registrado por outro membro da família: só quem registrou pode alterar ou excluir.';

/** Se o ID é de um lançamento visível de outro membro, explica por que não dá para mexer (sem expor privados). */
async function failNotOwn(ctx: ToolContext, tipo: 'gasto' | 'receita', id: string, fallback: string): Promise<never> {
  if (ctx.family) {
    const visible =
      tipo === 'gasto'
        ? await ctx.db.expense.findFirst({ where: { AND: [await visibleExpenses(ctx), { id }] } })
        : await ctx.db.income.findFirst({ where: { AND: [await visibleIncomes(ctx), { id }] } });
    if (visible) throw new ToolError(OTHER_MEMBER);
  }
  throw new ToolError(fallback);
}

function withAuthor<T extends object>(view: T, userId: string, names: Map<string, string>): T & { de?: string } {
  const name = names.get(userId);
  return name ? { ...view, de: name } : view;
}

export const listarGastos = defineTool({
  name: 'listar_gastos',
  description:
    'Lista lançamentos do usuário, do mais recente para o mais antigo, com seus IDs. ' +
    'Por padrão lista gastos; use tipo="receita" para receitas. Use antes de editar/excluir para descobrir o ID ' +
    '(ex.: "apagar o último" → limite 1).',
  schema: z.strictObject({
    tipo: Tipo.optional().describe('"gasto" (padrão) ou "receita".'),
    inicio: Data.optional().describe('Data inicial (inclusive).'),
    fim: Data.optional().describe('Data final (inclusive). Padrão: hoje.'),
    categoria: z.enum([...new Set([...EXPENSE_CATEGORIES, ...INCOME_CATEGORIES])]).optional(),
    limite: z.number().int().min(1).max(50).optional().describe('Máximo de itens (padrão 10, máx. 50).'),
  }),
  async run(input, ctx) {
    const tipo = input.tipo ?? 'gasto';
    const take = input.limite ?? 10;
    const range = input.inicio ? dayRange(input.inicio, input.fim ?? ctx.now.toISODate()!, ctx.now.zone) : undefined;

    if (tipo === 'gasto') {
      if (input.categoria && !EXPENSE_CATEGORIES.includes(input.categoria as ExpenseCategory)) {
        throw new ToolError(`Categoria ${input.categoria} não é de gasto. Use: ${EXPENSE_CATEGORIES.join(', ')}.`);
      }
      const [scope, names] = await Promise.all([visibleExpenses(ctx), authorNames(ctx)]);
      const rows = await ctx.db.expense.findMany({
        where: {
          ...scope,
          ...(range ? { paidAt: range } : {}),
          ...(input.categoria ? { category: input.categoria as ExpenseCategory } : {}),
        },
        orderBy: { paidAt: 'desc' },
        take,
      });
      const total = rows.reduce((s, r) => s + r.amountCents, 0);
      return { itens: rows.map((r) => withAuthor(expenseView(r, ctx), r.userId, names)), quantidade: rows.length, total_listado: brl(total) };
    }

    if (input.categoria && !INCOME_CATEGORIES.includes(input.categoria as IncomeCategory)) {
      throw new ToolError(`Categoria ${input.categoria} não é de receita. Use: ${INCOME_CATEGORIES.join(', ')}.`);
    }
    const [scope, names] = await Promise.all([visibleIncomes(ctx), authorNames(ctx)]);
    const rows = await ctx.db.income.findMany({
      where: {
        ...scope,
        ...(range ? { receivedAt: range } : {}),
        ...(input.categoria ? { category: input.categoria as IncomeCategory } : {}),
      },
      orderBy: { receivedAt: 'desc' },
      take,
    });
    const total = rows.reduce((s, r) => s + r.amountCents, 0);
    return { itens: rows.map((r) => withAuthor(incomeView(r, ctx), r.userId, names)), quantidade: rows.length, total_listado: brl(total) };
  },
});

export const editarLancamento = defineTool({
  name: 'editar_lancamento',
  description:
    'Corrige um gasto ou receita já registrado. Informe tipo, id e apenas os campos que mudam. ' +
    'Se não souber o ID, chame listar_gastos antes.',
  schema: z
    .strictObject({
      tipo: Tipo,
      id: Id,
      valor_centavos: ValorCentavos.optional(),
      categoria: z.string().optional().describe('Nova categoria (do enum do tipo correspondente).'),
      descricao: Descricao.optional(),
      data: Data.optional(),
      privado: Privado.optional(),
    })
    .refine(
      (v) => [v.valor_centavos, v.categoria, v.descricao, v.data, v.privado].some((x) => x !== undefined),
      'informe ao menos um campo para alterar',
    ),
  async run(input, ctx) {
    if (input.tipo === 'gasto') {
      if (input.categoria && !EXPENSE_CATEGORIES.includes(input.categoria as ExpenseCategory)) {
        throw new ToolError(`Categoria inválida para gasto. Use: ${EXPENSE_CATEGORIES.join(', ')}.`);
      }
      const found = await ctx.db.expense.findFirst({ where: { id: input.id, userId: ctx.user.id, deletedAt: null } });
      if (!found) return failNotOwn(ctx, 'gasto', input.id, 'Gasto não encontrado. Use listar_gastos para achar o ID correto.');
      const e = await ctx.db.expense.update({
        where: { id: found.id },
        data: {
          ...(input.valor_centavos !== undefined ? { amountCents: input.valor_centavos } : {}),
          ...(input.categoria ? { category: input.categoria as ExpenseCategory } : {}),
          ...(input.descricao ? { description: input.descricao } : {}),
          ...(input.data ? { paidAt: entryInstant(input.data, ctx.now) } : {}),
          ...(input.privado !== undefined ? { private: input.privado } : {}),
        },
      });
      return { antes: expenseView(found, ctx), depois: expenseView(e, ctx) };
    }

    if (input.categoria && !INCOME_CATEGORIES.includes(input.categoria as IncomeCategory)) {
      throw new ToolError(`Categoria inválida para receita. Use: ${INCOME_CATEGORIES.join(', ')}.`);
    }
    const found = await ctx.db.income.findFirst({ where: { id: input.id, userId: ctx.user.id, deletedAt: null } });
    if (!found) return failNotOwn(ctx, 'receita', input.id, 'Receita não encontrada. Use listar_gastos com tipo="receita" para achar o ID.');
    const i = await ctx.db.income.update({
      where: { id: found.id },
      data: {
        ...(input.valor_centavos !== undefined ? { amountCents: input.valor_centavos } : {}),
        ...(input.categoria ? { category: input.categoria as IncomeCategory } : {}),
        ...(input.descricao ? { description: input.descricao } : {}),
        ...(input.data ? { receivedAt: entryInstant(input.data, ctx.now) } : {}),
        ...(input.privado !== undefined ? { private: input.privado } : {}),
      },
    });
    return { antes: incomeView(found, ctx), depois: incomeView(i, ctx) };
  },
});

export const excluirLancamento = defineTool({
  name: 'excluir_lancamento',
  description:
    'Exclui um gasto ou receita pelo ID. Use quando o usuário pedir para apagar/cancelar um lançamento. ' +
    'Se não souber o ID, chame listar_gastos antes. Confirme ao usuário o que foi excluído.',
  schema: z.strictObject({ tipo: Tipo, id: Id }),
  async run(input, ctx) {
    const deletedAt = ctx.now.toJSDate();
    if (input.tipo === 'gasto') {
      const found = await ctx.db.expense.findFirst({ where: { id: input.id, userId: ctx.user.id, deletedAt: null } });
      if (!found) return failNotOwn(ctx, 'gasto', input.id, 'Gasto não encontrado (ou já excluído).');
      await ctx.db.expense.update({ where: { id: found.id }, data: { deletedAt } });
      return { excluido: expenseView(found, ctx) };
    }
    const found = await ctx.db.income.findFirst({ where: { id: input.id, userId: ctx.user.id, deletedAt: null } });
    if (!found) return failNotOwn(ctx, 'receita', input.id, 'Receita não encontrada (ou já excluída).');
    await ctx.db.income.update({ where: { id: found.id }, data: { deletedAt } });
    return { excluido: incomeView(found, ctx) };
  },
});

export const resumoPeriodo = defineTool({
  name: 'resumo_periodo',
  premium: true,
  description:
    'Resumo financeiro de um período: total de gastos, total de receitas, saldo e gastos por categoria. ' +
    'Use para perguntas como "quanto gastei esse mês?" ou "como foi a semana?".',
  schema: z.strictObject({
    inicio: Data.describe('Data inicial (inclusive).'),
    fim: Data.describe('Data final (inclusive).'),
  }),
  async run(input, ctx) {
    const range = dayRange(input.inicio, input.fim, ctx.now.zone);
    const [expScope, incScope] = await Promise.all([visibleExpenses(ctx), visibleIncomes(ctx)]);
    const [expenses, incomes] = await Promise.all([
      ctx.db.expense.findMany({
        where: { ...expScope, paidAt: range },
        select: { amountCents: true, category: true },
      }),
      ctx.db.income.findMany({
        where: { ...incScope, receivedAt: range },
        select: { amountCents: true },
      }),
    ]);
    const totalGastos = expenses.reduce((s, e) => s + e.amountCents, 0);
    const totalReceitas = incomes.reduce((s, i) => s + i.amountCents, 0);
    const porCategoria = new Map<string, number>();
    for (const e of expenses) porCategoria.set(e.category, (porCategoria.get(e.category) ?? 0) + e.amountCents);

    return {
      periodo: `${day(range.gte, ctx)} a ${day(range.lte, ctx)}`,
      ...(ctx.family && (await ctx.family.memberIds(ctx.user)).length > 1
        ? { escopo: 'família (seus lançamentos + os não privados dos outros membros)' }
        : {}),
      total_gastos: brl(totalGastos),
      total_receitas: brl(totalReceitas),
      saldo: brl(totalReceitas - totalGastos),
      quantidade_gastos: expenses.length,
      quantidade_receitas: incomes.length,
      gastos_por_categoria: [...porCategoria.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([categoria, cents]) => ({
          categoria,
          total: brl(cents),
          percentual: totalGastos ? Math.round((cents / totalGastos) * 100) : 0,
        })),
    };
  },
});

export function createFinanceRegistry(): ToolRegistry {
  return new ToolRegistry([
    registrarGasto,
    registrarReceita,
    listarGastos,
    editarLancamento,
    excluirLancamento,
    resumoPeriodo,
    // Novas tools sempre no FIM: a ordem faz parte do prefixo do prompt cache.
    listarRecorrentes,
    ignorarRecorrente,
    relatorioPdf,
    configRelatorio,
  ]);
}
