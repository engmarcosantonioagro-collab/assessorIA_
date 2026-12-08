import { ExpenseCategory, IncomeCategory, type PrismaClient, type User } from '@assessoria/db';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { DEFAULT_TZ } from '../dates.js';
import { consumeLoginToken, parseCookies, revokeSession, SESSION_COOKIE, SESSION_TTL_MS, sessionCookie, userFromSession } from './auth.js';
import { byCategory, goalsProgress, monthRange } from './summary.js';
import { familyScope } from '../family/scope.js';
import { isMonth, reportData } from '../report/data.js';
import { buildPdf } from '../report/pdf.js';
import { reportFilename } from '../report/send.js';

export type WebDb = Pick<PrismaClient, 'user' | 'expense' | 'income' | 'goal' | 'household' | 'webLoginToken' | 'webSession' | 'recurring'>;

export interface WebRoutesDeps {
  db: WebDb;
  /** Origem pública do painel (APP_URL). Requisições que alteram dados precisam vir dela. */
  appUrl: string;
  now?: () => Date;
}

declare module 'fastify' {
  interface FastifyRequest {
    webUser?: User;
  }
}

const Month = z.string().regex(/^\d{4}-\d{2}$/).optional();
const Kind = z.enum(['expense', 'income']);
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
const Cents = z.number().int('valor em centavos').positive('valor deve ser maior que zero').max(100_000_000_00, 'valor alto demais');
const Description = z.string().trim().min(1, 'descrição obrigatória').max(120);

const EntryPatch = z
  .strictObject({ amountCents: Cents, category: z.string(), description: Description, date: Day })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'nada para alterar');

const GoalPut = z.strictObject({ category: z.enum(ExpenseCategory).nullable(), monthlyLimitCents: Cents });

const EXPENSE = Object.values(ExpenseCategory) as string[];
const INCOME = Object.values(IncomeCategory) as string[];

function zoneOf(u: User): string {
  return DateTime.local().setZone(u.timezone).isValid ? u.timezone : DEFAULT_TZ;
}

function bad(reply: FastifyReply, message: string, status = 400) {
  return reply.code(status).send({ error: message });
}

/** API JSON do painel em /web/*. Autenticação por cookie de sessão (link mágico do WhatsApp). */
export async function webRoutes(app: FastifyInstance, deps: WebRoutesDeps) {
  const now = () => deps.now?.() ?? new Date();
  const appOrigin = new URL(deps.appUrl).origin;
  const secure = appOrigin.startsWith('https:');
  const db = deps.db;
  const scope = familyScope(db);
  const AND = <T>(...w: T[]) => ({ AND: w });

  /** Metas da família (gravadas no dono) com o gasto do mês que conta para elas. */
  async function goalsFor(u: User, range: ReturnType<typeof monthRange>) {
    const [ownerId, goalScope] = await Promise.all([scope.budgetOwnerId(u), scope.goalExpenses(u)]);
    const [goals, expenses] = await Promise.all([
      db.goal.findMany({ where: { userId: ownerId, deletedAt: null }, select: { id: true, category: true, monthlyLimitCents: true } }),
      db.expense.findMany({ where: AND(goalScope, { paidAt: { gte: range.start.toJSDate(), lt: range.end.toJSDate() } }), select: { amountCents: true, category: true } }),
    ]);
    return goalsProgress(goals, expenses, range.reference);
  }

  // O parser global guarda o corpo bruto (assinatura do webhook); aqui convertemos para JSON.
  app.addHook('preValidation', async (req, reply) => {
    if (Buffer.isBuffer(req.body)) {
      try {
        req.body = req.body.length ? JSON.parse(req.body.toString('utf8')) : {};
      } catch {
        return bad(reply, 'JSON inválido');
      }
    }
  });

  // CSRF: além do SameSite=Lax, métodos que alteram dados exigem Origin igual à do painel.
  app.addHook('onRequest', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers.origin !== appOrigin) {
      return bad(reply, 'origem não permitida', 403);
    }
  });

  const auth = async (req: FastifyRequest, reply: FastifyReply) => {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    const user = await userFromSession(db, token, now());
    if (!user) return bad(reply, 'não autenticado', 401);
    req.webUser = user;
  };

  app.post('/auth/consume', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
    const body = z.object({ token: z.string() }).safeParse(req.body);
    if (!body.success) return bad(reply, 'token ausente');
    const session = await consumeLoginToken(db, body.data.token, now());
    if (!session) return bad(reply, 'link inválido ou expirado', 401);
    req.log.info({ userId: session.userId }, 'web: login');
    reply.header('Set-Cookie', sessionCookie(session.sessionToken, { secure, maxAgeSeconds: SESSION_TTL_MS / 1000 }));
    return { ok: true };
  });

  app.post('/auth/logout', async (req, reply) => {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (token) await revokeSession(db, token, now());
    reply.header('Set-Cookie', sessionCookie('', { secure, maxAgeSeconds: 0 }));
    return { ok: true };
  });

  app.get('/me', { preHandler: auth }, async (req) => {
    const u = req.webUser!;
    const members = await scope.members(u);
    return {
      name: u.name,
      timezone: zoneOf(u),
      plan: u.plan,
      hasAccess: await scope.hasAccessFamily(u, now()),
      family: members.length ? members.map((m) => ({ name: m.name, isOwner: m.isOwner, isMe: m.id === u.id })) : null,
      today: DateTime.fromJSDate(now(), { zone: zoneOf(u) }).toISODate(),
    };
  });

  app.get('/summary', { preHandler: auth }, async (req, reply) => {
    const q = z.object({ month: Month }).safeParse(req.query);
    if (!q.success) return bad(reply, 'mês inválido (use AAAA-MM)');
    const u = req.webUser!;
    const range = monthRange(q.data.month, DateTime.fromJSDate(now(), { zone: zoneOf(u) }));
    const prev = monthRange(range.start.minus({ months: 1 }).toFormat('yyyy-MM'), range.reference);
    const span = (r: typeof range) => ({ gte: r.start.toJSDate(), lt: r.end.toJSDate() });

    const [expScope, incScope] = await Promise.all([scope.visibleExpenses(u), scope.visibleIncomes(u)]);
    const [expenses, incomes, previous, goals] = await Promise.all([
      db.expense.findMany({ where: AND(expScope, { paidAt: span(range) }), select: { amountCents: true, category: true } }),
      db.income.findMany({ where: AND(incScope, { receivedAt: span(range) }), select: { amountCents: true, category: true } }),
      db.expense.findMany({ where: AND(expScope, { paidAt: span(prev) }), select: { amountCents: true } }),
      goalsFor(u, range),
    ]);
    const sum = (l: { amountCents: number }[]) => l.reduce((n, e) => n + e.amountCents, 0);
    const expenseCents = sum(expenses);
    const incomeCents = sum(incomes);
    return {
      month: range.month,
      expenseCents,
      incomeCents,
      balanceCents: incomeCents - expenseCents,
      previousExpenseCents: sum(previous),
      expensesByCategory: byCategory(expenses),
      incomesByCategory: byCategory(incomes),
      goals,
    };
  });

  // Relatório em PDF do mês (Pro). Mesmo escopo do resumo; gerado em memória a cada pedido.
  app.get('/report/:month.pdf', { preHandler: auth, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { month } = req.params as { month: string };
    if (!isMonth(month)) return bad(reply, 'mês inválido (use AAAA-MM)');
    const u = req.webUser!;
    if (!(await scope.hasAccessFamily(u, now()))) return bad(reply, 'O relatório em PDF é do plano Pro.', 403);
    const zone = zoneOf(u);
    if (DateTime.fromFormat(month, 'yyyy-MM', { zone }) > DateTime.fromJSDate(now(), { zone })) return bad(reply, 'esse mês ainda não começou');
    const pdf = await buildPdf(await reportData({ db, scope }, u, month, now()));
    req.log.info({ userId: u.id, month }, 'web: relatório baixado');
    return reply
      .type('application/pdf')
      .header('Content-Disposition', `attachment; filename="${reportFilename(month)}"`)
      .send(pdf);
  });

  app.get('/entries', { preHandler: auth }, async (req, reply) => {
    const q = z.object({ month: Month, kind: Kind.optional() }).safeParse(req.query);
    if (!q.success) return bad(reply, 'parâmetros inválidos');
    const u = req.webUser!;
    const zone = zoneOf(u);
    const range = monthRange(q.data.month, DateTime.fromJSDate(now(), { zone }));
    const span = { gte: range.start.toJSDate(), lt: range.end.toJSDate() };
    const select = { id: true, userId: true, amountCents: true, category: true, description: true, source: true, private: true } as const;
    const [expScope, incScope, members] = await Promise.all([scope.visibleExpenses(u), scope.visibleIncomes(u), scope.members(u)]);
    const names = new Map(members.map((m) => [m.id, m.name]));
    const [expenses, incomes] = await Promise.all([
      q.data.kind === 'income' ? [] : db.expense.findMany({ where: AND(expScope, { paidAt: span }), select: { ...select, paidAt: true }, orderBy: { paidAt: 'desc' }, take: 1000 }),
      q.data.kind === 'expense' ? [] : db.income.findMany({ where: AND(incScope, { receivedAt: span }), select: { ...select, receivedAt: true }, orderBy: { receivedAt: 'desc' }, take: 1000 }),
    ]);
    // Só quem registrou edita; para os outros, mostra o nome do autor.
    const author = ({ userId, ...e }: { userId: string } & Record<string, unknown>) => ({
      ...e,
      mine: userId === u.id,
      memberName: userId === u.id ? null : (names.get(userId) ?? 'Outro membro'),
    });
    const day = (d: Date) => DateTime.fromJSDate(d, { zone }).toISODate()!;
    const entries = [
      ...expenses.map(({ paidAt, ...e }) => ({ ...author(e), kind: 'expense' as const, date: day(paidAt), at: paidAt })),
      ...incomes.map(({ receivedAt, ...i }) => ({ ...author(i), kind: 'income' as const, date: day(receivedAt), at: receivedAt })),
    ]
      .sort((a, b) => b.at.getTime() - a.at.getTime())
      .map(({ at: _at, ...e }) => e);
    return { month: range.month, entries };
  });

  app.patch('/entries/:kind/:id', { preHandler: auth }, async (req, reply) => {
    const params = z.object({ kind: Kind, id: z.string().min(1) }).safeParse(req.params);
    if (!params.success) return bad(reply, 'lançamento inválido', 404);
    const body = EntryPatch.safeParse(req.body);
    if (!body.success) return bad(reply, body.error.issues[0]?.message ?? 'dados inválidos');
    const { kind, id } = params.data;
    const { amountCents, category, description, date } = body.data;
    if (category !== undefined && !(kind === 'expense' ? EXPENSE : INCOME).includes(category)) return bad(reply, 'categoria inválida');

    const u = req.webUser!;
    // Só tem o dia: meio-dia local evita escorregar de dia ao converter para UTC.
    const at = date ? DateTime.fromISO(date, { zone: zoneOf(u) }).set({ hour: 12 }) : null;
    if (at && !at.isValid) return bad(reply, 'data inválida');
    const data = {
      ...(amountCents !== undefined ? { amountCents } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(category !== undefined ? { category } : {}),
    };
    const where = { id, userId: u.id, deletedAt: null };
    const { count } =
      kind === 'expense'
        ? await db.expense.updateMany({ where, data: { ...data, category: data.category as ExpenseCategory | undefined, ...(at ? { paidAt: at.toJSDate() } : {}) } })
        : await db.income.updateMany({ where, data: { ...data, category: data.category as IncomeCategory | undefined, ...(at ? { receivedAt: at.toJSDate() } : {}) } });
    if (count === 0) return bad(reply, 'lançamento não encontrado', 404);
    return { ok: true };
  });

  app.delete('/entries/:kind/:id', { preHandler: auth }, async (req, reply) => {
    const params = z.object({ kind: Kind, id: z.string().min(1) }).safeParse(req.params);
    if (!params.success) return bad(reply, 'lançamento inválido', 404);
    const where = { id: params.data.id, userId: req.webUser!.id, deletedAt: null };
    const data = { deletedAt: now() };
    const { count } = params.data.kind === 'expense' ? await db.expense.updateMany({ where, data }) : await db.income.updateMany({ where, data });
    if (count === 0) return bad(reply, 'lançamento não encontrado', 404);
    return { ok: true };
  });

  app.get('/goals', { preHandler: auth }, async (req, reply) => {
    const q = z.object({ month: Month }).safeParse(req.query);
    if (!q.success) return bad(reply, 'mês inválido (use AAAA-MM)');
    const u = req.webUser!;
    const range = monthRange(q.data.month, DateTime.fromJSDate(now(), { zone: zoneOf(u) }));
    return { month: range.month, goals: await goalsFor(u, range) };
  });

  /** Cria ou atualiza a meta da categoria (uma meta ativa por categoria; null = total do mês). */
  app.put('/goals', { preHandler: auth }, async (req, reply) => {
    const body = GoalPut.safeParse(req.body);
    if (!body.success) return bad(reply, body.error.issues[0]?.message ?? 'dados inválidos');
    // Metas da família ficam no dono; qualquer membro pode ajustá-las.
    const ownerId = await scope.budgetOwnerId(req.webUser!);
    const existing = await db.goal.findFirst({ where: { userId: ownerId, deletedAt: null, category: body.data.category } });
    const goal = existing
      ? await db.goal.update({ where: { id: existing.id }, data: { monthlyLimitCents: body.data.monthlyLimitCents } })
      : await db.goal.create({ data: { userId: ownerId, ...body.data } });
    return { id: goal.id };
  });

  app.delete('/goals/:id', { preHandler: auth }, async (req, reply) => {
    const id = (req.params as { id?: string }).id ?? '';
    const ownerId = await scope.budgetOwnerId(req.webUser!);
    const { count } = await db.goal.updateMany({ where: { id, userId: ownerId, deletedAt: null }, data: { deletedAt: now() } });
    if (count === 0) return bad(reply, 'meta não encontrada', 404);
    return { ok: true };
  });
}
