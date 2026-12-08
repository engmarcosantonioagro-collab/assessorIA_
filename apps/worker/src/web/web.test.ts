import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildServer } from '../server.js';
import { createFakeWebDb } from '../test/fake-db.js';
import { consumeLoginToken, createLoginLink, hashToken, LOGIN_TOKEN_TTL_MS, MAX_LINKS_PER_WINDOW, parseCookies, TooManyLinksError } from './auth.js';
import { monthRange } from './summary.js';
import { DateTime } from 'luxon';

const APP = 'https://app.exemplo.com.br';
const NOW = new Date('2026-12-15T15:00:00Z'); // 15/12 11h em Campo Grande
let now = NOW;
let fake: ReturnType<typeof createFakeWebDb>;
let app: FastifyInstance;
let userId: string;

const tokenOf = (link: string) => link.split('#t=')[1]!;

async function login(): Promise<string> {
  const link = await createLoginLink(fake.db, userId, APP, now);
  const res = await app.inject({ method: 'POST', url: '/web/auth/consume', headers: { origin: APP, 'content-type': 'application/json' }, payload: { token: tokenOf(link) } });
  expect(res.statusCode).toBe(200);
  const cookie = String(res.headers['set-cookie']);
  return cookie.split(';')[0]!;
}

const get = (url: string, cookie?: string) => app.inject({ method: 'GET', url, headers: cookie ? { cookie } : {} });
const send = (method: 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, cookie: string, payload?: object, origin: string | null = APP) =>
  app.inject({
    method,
    url,
    headers: { cookie, ...(origin ? { origin } : {}), ...(payload ? { 'content-type': 'application/json' } : {}) },
    ...(payload ? { payload } : {}),
  });

beforeEach(async () => {
  now = NOW;
  fake = createFakeWebDb();
  const u = await fake.base.raw.user.create({ data: { phoneHash: 'h1', name: 'Ana', termsAcceptedAt: new Date('2026-11-01') } as never });
  userId = u.id;
  app = await buildServer({ appSecret: 's', verifyToken: 'v', enqueueInbound: async () => {}, web: { db: fake.db, appUrl: APP, now: () => now } });
});
afterEach(() => app.close());

describe('link mágico', () => {
  it('token vai no fragmento e só o hash é gravado', async () => {
    const link = await createLoginLink(fake.db, userId, APP, now);
    expect(link).toMatch(/^https:\/\/app\.exemplo\.com\.br\/entrar#t=[A-Za-z0-9_-]{43}$/);
    const row = fake.webLoginToken.rows[0]!;
    expect(row.tokenHash).toBe(hashToken(tokenOf(link)));
    expect(JSON.stringify(row)).not.toContain(tokenOf(link));
    expect(row.expiresAt).toEqual(new Date(NOW.getTime() + LOGIN_TOKEN_TTL_MS));
  });

  it('uso único', async () => {
    const t = tokenOf(await createLoginLink(fake.db, userId, APP, now));
    expect(await consumeLoginToken(fake.db, t, now)).not.toBeNull();
    expect(await consumeLoginToken(fake.db, t, now)).toBeNull();
  });

  it('expira em 15 minutos', async () => {
    const t = tokenOf(await createLoginLink(fake.db, userId, APP, now));
    expect(await consumeLoginToken(fake.db, t, new Date(NOW.getTime() + LOGIN_TOKEN_TTL_MS))).toBeNull();
  });

  it('limita links por janela', async () => {
    for (let i = 0; i < MAX_LINKS_PER_WINDOW; i++) await createLoginLink(fake.db, userId, APP, now);
    await expect(createLoginLink(fake.db, userId, APP, now)).rejects.toBeInstanceOf(TooManyLinksError);
    await expect(createLoginLink(fake.db, userId, APP, new Date(NOW.getTime() + LOGIN_TOKEN_TTL_MS + 1))).resolves.toContain('#t=');
  });

  it('token lixo não chega ao banco', async () => {
    expect(await consumeLoginToken(fake.db, "x' OR 1=1", now)).toBeNull();
  });
});

describe('sessão', () => {
  it('consume define cookie httpOnly, SameSite=Lax, Secure e 30 dias', async () => {
    const t = tokenOf(await createLoginLink(fake.db, userId, APP, now));
    const res = await app.inject({ method: 'POST', url: '/web/auth/consume', headers: { origin: APP, 'content-type': 'application/json' }, payload: { token: t } });
    const cookie = String(res.headers['set-cookie']);
    expect(cookie).toMatch(/^sid=[A-Za-z0-9_-]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure$/);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('link inválido → 401 sem cookie', async () => {
    const res = await app.inject({ method: 'POST', url: '/web/auth/consume', headers: { origin: APP, 'content-type': 'application/json' }, payload: { token: 'a'.repeat(43) } });
    expect(res.statusCode).toBe(401);
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('rotas exigem sessão; logout revoga', async () => {
    expect((await get('/web/me')).statusCode).toBe(401);
    const cookie = await login();
    const me = await get('/web/me', cookie);
    expect(me.json()).toMatchObject({ name: 'Ana', timezone: 'America/Campo_Grande', today: '2026-12-15' });
    expect((await send('POST', '/web/auth/logout', cookie)).headers['set-cookie']).toContain('Max-Age=0');
    expect((await get('/web/me', cookie)).statusCode).toBe(401);
  });

  it('sessão expira', async () => {
    const cookie = await login();
    now = new Date(NOW.getTime() + 31 * 24 * 3600_000);
    expect((await get('/web/me', cookie)).statusCode).toBe(401);
  });

  it('CSRF: alteração sem Origin do painel é recusada', async () => {
    const cookie = await login();
    expect((await send('PUT', '/web/goals', cookie, { category: null, monthlyLimitCents: 100 }, 'https://evil.example')).statusCode).toBe(403);
    expect((await send('PUT', '/web/goals', cookie, { category: null, monthlyLimitCents: 100 }, null)).statusCode).toBe(403);
    expect(fake.fin.goal.rows).toHaveLength(0);
  });

  it('parseCookies', () => {
    expect(parseCookies('a=1; sid=x%20y; bad; sid=z')).toEqual({ a: '1', sid: 'x y' });
  });
});

describe('dados', () => {
  let cookie: string;
  const at = (iso: string) => DateTime.fromISO(iso, { zone: 'America/Campo_Grande' }).toJSDate();
  beforeEach(async () => {
    cookie = await login();
    const e = (amountCents: number, category: string, paidAt: Date, extra = {}) =>
      fake.fin.expense.create({ data: { userId, amountCents, category, description: category.toLowerCase(), paidAt, ...extra } });
    await e(50000, 'MERCADO', at('2026-12-02T10:00'));
    await e(12000, 'TRANSPORTE', at('2026-12-10T10:00'));
    await e(9900, 'LAZER', at('2026-12-01T00:30'));
    await e(70000, 'MERCADO', at('2026-11-30T23:30')); // novembro
    await e(1000, 'LAZER', at('2026-12-05T10:00'), { deletedAt: new Date() });
    await e(99999, 'MERCADO', at('2026-12-05T10:00'), { userId: 'outro' });
    await fake.fin.income.create({ data: { userId, amountCents: 500000, category: 'SALARIO', description: 'salário', receivedAt: at('2026-12-05T12:00') } });
    await fake.fin.goal.create({ data: { userId, category: 'LAZER', monthlyLimitCents: 10000 } });
  });

  it('resumo do mês no fuso do usuário, sem excluídos nem dados de outros', async () => {
    const res = (await get('/web/summary?month=2026-12', cookie)).json();
    expect(res).toMatchObject({
      month: '2026-12',
      expenseCents: 71900,
      incomeCents: 500000,
      balanceCents: 428100,
      previousExpenseCents: 70000,
      expensesByCategory: [
        { category: 'MERCADO', cents: 50000 },
        { category: 'TRANSPORTE', cents: 12000 },
        { category: 'LAZER', cents: 9900 },
      ],
      incomesByCategory: [{ category: 'SALARIO', cents: 500000 }],
    });
    expect(res.goals[0]).toMatchObject({ category: 'LAZER', spentCents: 9900, pct: 99, atRisk: true, exceeded: false });
  });

  it('mês inválido → 400; ausente → mês corrente', async () => {
    expect((await get('/web/summary?month=2026-13x', cookie)).statusCode).toBe(400);
    expect((await get('/web/summary', cookie)).json().month).toBe('2026-12');
  });

  it('lista lançamentos do mês, mais recentes primeiro', async () => {
    const { entries } = (await get('/web/entries?month=2026-12', cookie)).json();
    expect(entries.map((e: { kind: string; date: string }) => `${e.kind}:${e.date}`)).toEqual([
      'expense:2026-12-10',
      'income:2026-12-05',
      'expense:2026-12-02',
      'expense:2026-12-01',
    ]);
    expect((await get('/web/entries?month=2026-12&kind=income', cookie)).json().entries).toHaveLength(1);
  });

  it('edita lançamento (centavos, categoria, data ao meio-dia local)', async () => {
    const id = fake.fin.expenses[0]!.id;
    const res = await send('PATCH', `/web/entries/expense/${id}`, cookie, { amountCents: 5230, category: 'ALIMENTACAO', description: 'padaria', date: '2026-12-03' });
    expect(res.statusCode).toBe(200);
    expect(fake.fin.expenses[0]).toMatchObject({ amountCents: 5230, category: 'ALIMENTACAO', description: 'padaria', paidAt: new Date('2026-12-03T16:00:00Z') });
  });

  it.each([
    [{ amountCents: 52.3 }, 'valor em centavos'],
    [{ amountCents: -1 }, 'valor deve ser maior que zero'],
    [{ category: 'SALARIO' }, 'categoria inválida'],
    [{ date: '03/12/2026' }, 'use AAAA-MM-DD'],
    [{}, 'nada para alterar'],
    [{ userId: 'outro' }, undefined],
  ])('validação: %j', async (payload, msg) => {
    const res = await send('PATCH', `/web/entries/expense/${fake.fin.expenses[0]!.id}`, cookie, payload);
    expect(res.statusCode).toBe(400);
    if (msg) expect(res.json().error).toBe(msg);
    expect(fake.fin.expenses[0]!.amountCents).toBe(50000);
  });

  it('não edita nem exclui lançamento de outro usuário', async () => {
    const other = fake.fin.expenses.find((e) => e.userId === 'outro')!;
    expect((await send('PATCH', `/web/entries/expense/${other.id}`, cookie, { amountCents: 1 })).statusCode).toBe(404);
    expect((await send('DELETE', `/web/entries/expense/${other.id}`, cookie)).statusCode).toBe(404);
    expect(other.amountCents).toBe(99999);
    expect(other.deletedAt).toBeNull();
  });

  it('exclusão é lógica', async () => {
    const id = fake.fin.expenses[0]!.id;
    expect((await send('DELETE', `/web/entries/expense/${id}`, cookie)).statusCode).toBe(200);
    expect(fake.fin.expenses[0]!.deletedAt).toEqual(NOW);
    expect((await send('DELETE', `/web/entries/expense/${id}`, cookie)).statusCode).toBe(404);
  });

  it('metas: cria, atualiza a mesma categoria, lista com progresso e exclui', async () => {
    await send('PUT', '/web/goals', cookie, { category: 'MERCADO', monthlyLimitCents: 80000 });
    await send('PUT', '/web/goals', cookie, { category: 'MERCADO', monthlyLimitCents: 60000 });
    await send('PUT', '/web/goals', cookie, { category: null, monthlyLimitCents: 300000 });
    const { goals } = (await get('/web/goals?month=2026-12', cookie)).json();
    expect(goals).toHaveLength(3);
    expect(goals.find((g: { category: string }) => g.category === 'MERCADO')).toMatchObject({ limitCents: 60000, spentCents: 50000, pct: 83 });
    expect(goals.find((g: { category: string | null }) => g.category === null)).toMatchObject({ spentCents: 71900 });
    const id = goals[0].id;
    expect((await send('DELETE', `/web/goals/${id}`, cookie)).statusCode).toBe(200);
    expect((await get('/web/goals', cookie)).json().goals).toHaveLength(2);
    expect((await send('PUT', '/web/goals', cookie, { category: 'XYZ', monthlyLimitCents: 1 })).statusCode).toBe(400);
  });
});

describe('monthRange', () => {
  const now = DateTime.fromISO('2026-12-15T11:00', { zone: 'America/Campo_Grande' });
  it('mês passado usa o fim do mês como referência das metas', () => {
    const r = monthRange('2026-11', now);
    expect(r.reference.toISO()).toBe('2026-11-30T23:59:59.999-04:00');
    expect(monthRange('2026-12', now).reference).toEqual(now);
    expect(monthRange('2027-02', now).reference.toISODate()).toBe('2027-02-01');
    expect(monthRange('lixo', now).month).toBe('2026-12');
  });
});
