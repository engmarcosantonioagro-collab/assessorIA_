import { OnboardingStep, Prisma, type User } from '@assessoria/db';

type Row = Record<string, unknown> & { id: string };

/** Filtro estilo Prisma, só o que o código usa: igualdade, null, {in}, {not} e {gt, gte, lt, lte} (datas, números, strings). */
function cmp(a: unknown, b: unknown): number {
  const x = a instanceof Date ? a.getTime() : (a as number | string);
  const y = b instanceof Date ? b.getTime() : (b as number | string);
  return x < y ? -1 : x > y ? 1 : 0;
}

function matches(row: Row, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([k, cond]) => {
    if (k === 'AND') return (cond as Record<string, unknown>[]).every((w) => matches(row, w));
    if (k === 'OR') return (cond as Record<string, unknown>[]).some((w) => matches(row, w));
    const v = row[k];
    if (cond !== null && typeof cond === 'object' && !(cond instanceof Date)) {
      const c = cond as { in?: unknown[]; not?: unknown; gt?: unknown; gte?: unknown; lt?: unknown; lte?: unknown };
      if ('in' in c) return c.in!.includes(v);
      if ('not' in c) return c.not === null ? v != null : v !== c.not;
      if (v == null) return false;
      return (
        (c.gt === undefined || cmp(v, c.gt) > 0) &&
        (c.gte === undefined || cmp(v, c.gte) >= 0) &&
        (c.lt === undefined || cmp(v, c.lt) < 0) &&
        (c.lte === undefined || cmp(v, c.lte) <= 0)
      );
    }
    if (cond instanceof Date) return v instanceof Date && v.getTime() === cond.getTime();
    return v === cond;
  });
}

/** `unique`: campos únicos; um array é uma chave composta (como `@@unique([a, b])`, nulos não colidem). */
function collection<T extends Row>(prefix: string, defaults: () => Partial<T>, unique: (string | string[])[] = []) {
  let rows: T[] = [];
  let seq = 0;
  const checkUnique = (row: T, ignoreId?: string) => {
    for (const key of ['id', ...unique]) {
      const fields = Array.isArray(key) ? key : [key];
      if (fields.some((f) => row[f] == null)) continue;
      if (rows.some((r) => r.id !== ignoreId && fields.every((f) => r[f] === row[f]))) {
        throw new Prisma.PrismaClientKnownRequestError(`Unique constraint failed on ${fields.join(',')}`, { code: 'P2002', clientVersion: 'test' });
      }
    }
  };
  return {
    get rows() {
      return rows;
    },
    snapshot: () => rows.map((r) => ({ ...r })),
    restore: (s: T[]) => {
      rows = s;
    },
    async create({ data }: { data: Partial<T> }) {
      const now = new Date();
      const row = { id: `${prefix}${++seq}`, createdAt: now, updatedAt: now, ...defaults(), ...data } as unknown as T;
      checkUnique(row);
      rows.push(row);
      return { ...row };
    },
    async createMany({ data, skipDuplicates }: { data: Partial<T>[]; skipDuplicates?: boolean }) {
      let count = 0;
      for (const d of data) {
        try {
          await this.create({ data: d });
          count++;
        } catch (err) {
          if (!(skipDuplicates && err instanceof Prisma.PrismaClientKnownRequestError)) throw err;
        }
      }
      return { count };
    },
    async findUnique({ where }: { where: Record<string, unknown> }) {
      const row = rows.find((r) => matches(r, where));
      return row ? { ...row } : null;
    },
    async count({ where = {} }: { where?: Record<string, unknown> } = {}) {
      return rows.filter((r) => matches(r, where)).length;
    },
    async findFirst({ where }: { where: Record<string, unknown> }) {
      const row = rows.find((r) => matches(r, where));
      return row ? { ...row } : null;
    },
    async findMany({ where = {}, orderBy, take }: { where?: Record<string, unknown>; orderBy?: Record<string, 'asc' | 'desc'>; take?: number } = {}) {
      let out = rows.filter((r) => matches(r, where));
      if (orderBy) {
        const [[field, dir]] = Object.entries(orderBy) as [[string, 'asc' | 'desc']];
        out = [...out].sort((a, b) => cmp(a[field], b[field]) * (dir === 'desc' ? -1 : 1));
      }
      return out.slice(0, take ?? out.length).map((r) => ({ ...r }));
    },
    async update({ where, data }: { where: Record<string, unknown>; data: Partial<T> }) {
      const row = rows.find((r) => matches(r, where));
      if (!row) throw new Error('not found');
      checkUnique({ ...row, ...data }, row.id);
      Object.assign(row, data, { updatedAt: new Date() });
      return { ...row };
    },
    async updateMany({ where, data }: { where: Record<string, unknown>; data: Partial<T> }) {
      const hits = rows.filter((r) => matches(r, where));
      for (const r of hits) Object.assign(r, data, { updatedAt: new Date() });
      return { count: hits.length };
    },
    async delete({ where }: { where: Record<string, unknown> }) {
      const row = rows.find((r) => matches(r, where));
      if (!row) throw new Error('not found');
      rows = rows.filter((r) => r !== row);
      return { ...row };
    },
    async deleteMany({ where = {} }: { where?: Record<string, unknown> } = {}) {
      const before = rows.length;
      rows = rows.filter((r) => !matches(r, where));
      return { count: before - rows.length };
    },
  };
}

function userDefaults(): Partial<User> {
  return {
    phoneEnc: '',
    phoneHash: '',
    name: null,
    timezone: 'America/Campo_Grande',
    locale: 'pt-BR',
    currency: 'BRL',
    lastInboundAt: null,
    onboardingStep: OnboardingStep.NEW,
    termsVersion: null,
    termsAcceptedAt: null,
    weeklySummaryOptIn: false,
    weeklySummaryOptInAt: null,
    weeklySummarySentWeek: null,
    householdId: null,
    householdJoinedAt: null,
    plan: 'FREE',
    subscriptionStatus: 'NONE',
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    trialEndsAt: null,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    trialReminderSentAt: null,
    monthlyReportEnabled: true,
  };
}

/** Banco em memória com o subconjunto do Prisma usado pelo worker. Só para testes. */
export function createFakeDb() {
  const user = collection<User & Row>('u', userDefaults as () => Partial<User & Row>, ['phoneHash', 'stripeCustomerId', 'stripeSubscriptionId']);
  const stripeEvent = collection<Row>('evt', () => ({}));

  const userApi = Object.assign(Object.create(user) as typeof user, {
    async upsert(args: { where: { phoneHash: string }; create: Partial<User>; update: Partial<User> }) {
      const existing = user.rows.find((u) => u.phoneHash === args.where.phoneHash);
      if (existing) {
        Object.assign(existing, args.update, { updatedAt: new Date() });
        return { ...existing };
      }
      return user.create({ data: args.create as Partial<User & Row> });
    },
  });

  const db = {
    user: userApi,
    stripeEvent,
    /** Transação com rollback: em erro, restaura o estado anterior. */
    async $transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      const snap = { users: user.snapshot(), events: stripeEvent.snapshot() };
      try {
        return await fn(db);
      } catch (err) {
        user.restore(snap.users as never);
        stripeEvent.restore(snap.events);
        throw err;
      }
    },
  };

  return {
    db: db as never,
    get users() {
      return new Map(user.rows.map((u) => [u.id, u as User]));
    },
    userRows: () => user.rows as User[],
    events: () => stripeEvent.rows,
    raw: db,
  };
}

/** Banco em memória com o subconjunto de `prisma.expense` / `prisma.income` usado pelas tools. */
export function createFakeFinanceDb() {
  const keys = [['userId', 'externalId'], ['userId', 'importHash']];
  const expense = collection<Row>('e', () => ({ source: 'TEXT', private: false, deletedAt: null, externalId: null, importHash: null }), keys);
  const income = collection<Row>('i', () => ({ source: 'TEXT', private: false, deletedAt: null, externalId: null, importHash: null }), keys);
  // Chave primária composta (userId, kind, normDesc): o id sintético é a própria chave.
  const cache = collection<Row>('c', () => ({}));
  // Object.create (não spread): mantém o getter `rows` vivo.
  const categoryCache = Object.assign(Object.create(cache) as typeof cache, {
    create: ({ data }: { data: Record<string, unknown> }) =>
      cache.create({ data: { ...data, id: `${data.userId}|${data.kind}|${data.normDesc}` } }),
    createMany({ data, skipDuplicates }: { data: Record<string, unknown>[]; skipDuplicates?: boolean }) {
      return cache.createMany.call(categoryCache, { data, skipDuplicates });
    },
  });
  const goal = collection<Row>('g', () => ({ category: null, deletedAt: null }));
  return {
    db: { expense, income, categoryCache, goal } as never,
    goal,
    categoryCache,
    get expenses() {
      return expense.rows;
    },
    get incomes() {
      return income.rows;
    },
    expense,
    income,
  };
}

/**
 * Banco em memória com tudo: usuários, lançamentos, metas, família e login do painel.
 * `$transaction` restaura todas as coleções em caso de erro (como o Postgres faria).
 */
export function createFakeWebDb() {
  const base = createFakeDb();
  const fin = createFakeFinanceDb();
  const webLoginToken = collection<Row>('t', () => ({ usedAt: null }), ['tokenHash']);
  const webSession = collection<Row>('s', () => ({ revokedAt: null }), ['tokenHash']);
  const household = collection<Row>('hh', () => ({ deletedAt: null }));
  const householdInvite = collection<Row>('inv', () => ({ usedAt: null, usedById: null }), ['codeHash']);
  const recurring = collection<Row>(
    'rec',
    () => ({ status: 'ACTIVE', previousAmountCents: null, priceChangedAt: null, priceChangeNotifiedAt: null, reminderSentFor: null }),
    [['userId', 'normDesc']],
  );
  // Chaves estrangeiras para User/Household, como no Postgres (sem ON DELETE CASCADE): apagar quem ainda
  // é referenciado falha. Garante que a exclusão de conta apaga tudo antes do usuário.
  const fkError = (what: string) => new Prisma.PrismaClientKnownRequestError(`Foreign key constraint failed: ${what}`, { code: 'P2003', clientVersion: 'test' });
  const userFk = Object.create(base.raw.user) as typeof base.raw.user;
  userFk.delete = async (args: { where: Record<string, unknown> }) => {
    const target = base.raw.user.rows.find((r) => matches(r as Row, args.where));
    if (target) {
      const id = target.id;
      const refs: [string, { rows: Row[] }, string][] = [
        ['expense', fin.expense, 'userId'], ['income', fin.income, 'userId'], ['goal', fin.goal, 'userId'],
        ['categoryCache', fin.categoryCache, 'userId'], ['webLoginToken', webLoginToken, 'userId'], ['webSession', webSession, 'userId'],
        ['recurring', recurring, 'userId'], ['monthlyReport', reports, 'userId'], ['llmUsage', llmUsage, 'userId'], ['household', household, 'ownerId'], ['householdInvite', householdInvite, 'createdById'],
      ];
      for (const [name, c, field] of refs) if (c.rows.some((r) => r[field] === id)) throw fkError(`${name}.${field}`);
    }
    return base.raw.user.delete(args);
  };
  const householdFk = Object.create(household) as typeof household;
  householdFk.deleteMany = async (args: { where?: Record<string, unknown> } = {}) => {
    const ids = household.rows.filter((r) => matches(r, args.where ?? {})).map((r) => r.id);
    if (householdInvite.rows.some((r) => ids.includes(r.householdId as string))) throw fkError('householdInvite.householdId');
    if (base.raw.user.rows.some((r) => ids.includes(r.householdId as string))) throw fkError('user.householdId');
    return household.deleteMany(args);
  };
  const reports = collection<Row>('mr', () => ({ status: 'SENDING', attempts: 1, sentAt: null, error: null }), [['userId', 'month']]);
  const llmUsage = collection<Row>('llm', () => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }));
  const jobRun = collection<Row>('job', () => ({ status: 'RUNNING', finishedAt: null, durationMs: null, result: null, error: null }));
  // Chave composta do Prisma: where: { userId_month: { userId, month } }.
  const monthlyReport = Object.create(reports) as typeof reports;
  monthlyReport.findUnique = ({ where }: { where: Record<string, unknown> }) =>
    reports.findUnique({ where: (where.userId_month as Record<string, unknown>) ?? where });
  const all = { user: userFk, expense: fin.expense, income: fin.income, goal: fin.goal, household: householdFk, householdInvite, webLoginToken, webSession, recurring, monthlyReport, llmUsage, jobRun };
  const db: Record<string, unknown> = {
    ...all,
    categoryCache: fin.categoryCache,
    stripeEvent: base.raw.stripeEvent,
    async $transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      const snaps = Object.entries(all).map(([k, c]) => [k, (c as { snapshot: () => Row[] }).snapshot()] as const);
      try {
        return await fn(db);
      } catch (err) {
        for (const [k, snap] of snaps) (all[k as keyof typeof all] as unknown as { restore: (s: Row[]) => void }).restore(snap);
        throw err;
      }
    },
  };
  return { db: db as never, base, fin, webLoginToken, webSession, household, householdInvite, recurring, monthlyReport: reports, llmUsage, jobRun };
}
