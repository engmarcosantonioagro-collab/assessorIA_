import type { FastifyInstance } from 'fastify';
import { DateTime } from 'luxon';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '@assessoria/db';
import { runWeeklySummary } from '../crons/weekly-summary.js';
import { buildServer } from '../server.js';
import { createFakeWebDb } from '../test/fake-db.js';
import { createFinanceRegistry } from '../tools/finance.js';
import type { ToolContext } from '../tools/registry.js';
import { createLoginLink } from '../web/auth.js';
import { familyMsg, parseFamilyCommand, runFamilyCommand } from './commands.js';
import { createHouseholdService, FamilyError, hashInviteCode, INVITE_TTL_MS, MAX_MEMBERS, parseInviteCode } from './household.js';
import { familyScope } from './scope.js';

const NOW = new Date('2026-12-13T23:05:00Z'); // domingo 19h05 em Campo Grande
const ZONE = 'America/Campo_Grande';
const APP = 'https://app.exemplo.com.br';
const at = (iso: string) => DateTime.fromISO(iso, { zone: ZONE }).toJSDate();
const FAMILY_ACTIVE = { plan: 'FAMILY', subscriptionStatus: 'ACTIVE', currentPeriodEnd: new Date('2027-01-10T00:00:00Z') };

let fake: ReturnType<typeof createFakeWebDb>;
let service: ReturnType<typeof createHouseholdService>;
let scope: ReturnType<typeof familyScope>;
let n = 0;

async function user(name: string, over: Record<string, unknown> = {}): Promise<User> {
  return (await fake.base.raw.user.create({
    data: { phoneHash: `h${++n}`, name, termsAcceptedAt: new Date('2026-11-01'), weeklySummaryOptIn: true, ...over } as never,
  })) as User;
}
const fresh = async (u: User) => (await fake.base.raw.user.findUnique({ where: { id: u.id } })) as User;
const codeBody = (code: string) => parseInviteCode(code)!;

async function expense(u: User, amountCents: number, category: string, description: string, extra: Record<string, unknown> = {}) {
  return fake.fin.expense.create({ data: { userId: u.id, amountCents, category, description, paidAt: at('2026-12-10T12:00'), private: false, ...extra } });
}

/** Ana (dona, plano Família) + Bia (membro, gratuito); Caio sozinho; Davi e Edu em outra família. */
async function world() {
  const ana = await user('Ana', { ...FAMILY_ACTIVE, householdJoinedAt: null });
  const bia = await user('Bia');
  const caio = await user('Caio');
  const davi = await user('Davi', FAMILY_ACTIVE);
  const edu = await user('Edu');
  vi.setSystemTime(new Date(NOW.getTime() - 3000));
  const inv = await service.createInvite(ana);
  vi.setSystemTime(new Date(NOW.getTime() - 2000));
  await service.join(bia, codeBody(inv.code));
  const inv2 = await service.createInvite(davi);
  await service.join(edu, codeBody(inv2.code));
  vi.setSystemTime(NOW);

  const e = {
    anaPublic: await expense(ana, 10000, 'MERCADO', 'mercado da semana'),
    anaPrivate: await expense(ana, 2000, 'LAZER', 'cinema sozinha', { private: true }),
    biaPublic: await expense(bia, 5000, 'MERCADO', 'feira'),
    biaPrivate: await expense(bia, 7000, 'PRESENTES', 'presente surpresa', { private: true }),
    caio: await expense(caio, 99900, 'MERCADO', 'mercado do caio'),
    davi: await expense(davi, 88800, 'MERCADO', 'mercado do davi'),
  };
  await fake.fin.income.create({ data: { userId: bia.id, amountCents: 1, category: 'OUTROS', description: 'x', receivedAt: at('2026-12-10T12:00'), private: true } as never });
  return { ana: await fresh(ana), bia: await fresh(bia), caio: await fresh(caio), davi: await fresh(davi), edu: await fresh(edu), e };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  fake = createFakeWebDb();
  service = createHouseholdService(fake.db, { now: () => new Date() });
  scope = familyScope(fake.db);
});
afterEach(() => vi.useRealTimers());

async function visibleIds(u: User) {
  const rows = await fake.fin.expense.findMany({ where: (await scope.visibleExpenses(u)) as never });
  return rows.map((r) => r.description).sort();
}

describe('convites, entrada e saída', () => {
  it('só quem tem plano Família cria família; o convite vira dono', async () => {
    const pro = await user('Pro', { ...FAMILY_ACTIVE, plan: 'PRO' });
    await expect(service.createInvite(pro)).rejects.toMatchObject({ code: 'needs_family_plan' });
    const ana = await user('Ana', FAMILY_ACTIVE);
    const { code, expiresAt } = await service.createInvite(ana);
    expect(code).toMatch(/^FAM-[A-HJKMNP-Z2-9]{8}$/);
    expect(expiresAt).toEqual(new Date(NOW.getTime() + INVITE_TTL_MS));
    expect(fake.household.rows[0]).toMatchObject({ ownerId: ana.id });
    expect((await fresh(ana)).householdId).toBe(fake.household.rows[0]!.id);
    // Só o hash do código é gravado.
    expect(JSON.stringify(fake.householdInvite.rows)).not.toContain(code.slice(4));
    expect(fake.householdInvite.rows[0]!.codeHash).toBe(hashInviteCode(code.slice(4)));
  });

  it('convite é de uso único e expira', async () => {
    const ana = await user('Ana', FAMILY_ACTIVE);
    const [bia, caio] = [await user('Bia'), await user('Caio')];
    const { code } = await service.createInvite(ana);
    await service.join(bia, codeBody(code));
    await expect(service.join(caio, codeBody(code))).rejects.toMatchObject({ code: 'invalid_code' });

    const { code: c2 } = await service.createInvite(await fresh(ana));
    vi.setSystemTime(new Date(NOW.getTime() + INVITE_TTL_MS + 1));
    await expect(service.join(caio, codeBody(c2))).rejects.toMatchObject({ code: 'invalid_code' });
    expect((await fresh(caio)).householdId).toBeNull();
  });

  it('quem já está numa família não consome o convite', async () => {
    const { bia, ana } = await world();
    const { code } = await service.createInvite(ana);
    await expect(service.join(bia, codeBody(code))).rejects.toMatchObject({ code: 'already_member' });
    expect(fake.householdInvite.rows.at(-1)!.usedAt).toBeNull();
  });

  it('família cheia: entrada recusada e convite devolvido (rollback)', async () => {
    const ana = await user('Ana', FAMILY_ACTIVE);
    const codes: string[] = [];
    for (let i = 0; i < MAX_MEMBERS; i++) codes.push((await service.createInvite(await fresh(ana))).code);
    for (let i = 0; i < MAX_MEMBERS - 1; i++) await service.join(await user(`M${i}`), codeBody(codes[i]!));
    await expect(service.createInvite(await fresh(ana))).rejects.toMatchObject({ code: 'full' });
    // Um convite gerado antes de lotar: a entrada falha e o convite volta a valer.
    const late = await user('Atrasado');
    await expect(service.join(late, codeBody(codes[MAX_MEMBERS - 1]!))).rejects.toMatchObject({ code: 'full' });
    expect(fake.householdInvite.rows.find((r) => r.codeHash === hashInviteCode(codeBody(codes[MAX_MEMBERS - 1]!)))!.usedAt).toBeNull();
    expect((await fresh(late)).householdId).toBeNull();
  });

  it('só o dono convida', async () => {
    const { bia } = await world();
    await expect(service.createInvite(bia)).rejects.toMatchObject({ code: 'not_owner' });
  });

  it('dono sai: posse e metas vão para o membro mais antigo; convites abertos expiram', async () => {
    const { ana, bia } = await world();
    const goal = await fake.fin.goal.create({ data: { userId: ana.id, category: 'MERCADO', monthlyLimitCents: 50000 } });
    await service.createInvite(ana);
    const res = await service.leave(ana);
    expect(res).toEqual({ newOwnerId: bia.id, dissolved: false, remainingIds: [bia.id] });
    expect(fake.household.rows[0]).toMatchObject({ ownerId: bia.id, deletedAt: null });
    expect(fake.fin.goal.rows.find((g) => g.id === goal.id)!.userId).toBe(bia.id);
    expect((await fresh(ana)).householdId).toBeNull();
    const open = fake.householdInvite.rows.filter((r) => r.usedAt === null);
    expect(open.every((r) => (r.expiresAt as Date) <= new Date())).toBe(true);
    expect(await scope.budgetOwnerId(await fresh(bia))).toBe(bia.id);
  });

  it('último membro sai: família encerrada', async () => {
    const { ana, bia } = await world();
    await service.leave(bia);
    expect(await service.leave(await fresh(ana))).toMatchObject({ dissolved: true });
    expect(fake.household.rows[0]!.deletedAt).toBeInstanceOf(Date);
    await expect(service.leave(await fresh(ana))).rejects.toBeInstanceOf(FamilyError);
  });

  it('parseInviteCode exige o prefixo FAM (não confunde com palavras)', () => {
    expect(parseInviteCode('FAM-ABCD2345')).toBe('ABCD2345');
    expect(parseInviteCode('  fam abcd2345 ')).toBe('ABCD2345');
    expect(parseInviteCode('entrar na família FAM-ABCD2345')).toBe('ABCD2345');
    expect(parseInviteCode('PARABENS')).toBeNull();
    expect(parseInviteCode('FAM-ABCD234O')).toBeNull(); // O não existe no alfabeto
  });
});

describe('isolamento: escopo', () => {
  it('cada um vê os próprios (inclusive privados) + os não privados da família, nada de fora', async () => {
    const { ana, bia, caio, davi } = await world();
    expect(await visibleIds(ana)).toEqual(['cinema sozinha', 'feira', 'mercado da semana']);
    expect(await visibleIds(bia)).toEqual(['feira', 'mercado da semana', 'presente surpresa']);
    expect(await visibleIds(caio)).toEqual(['mercado do caio']);
    expect(await visibleIds(davi)).toEqual(['mercado do davi']);
  });

  it('receitas privadas também ficam de fora', async () => {
    const { ana } = await world();
    const rows = await fake.fin.income.findMany({ where: (await scope.visibleIncomes(ana)) as never });
    expect(rows).toHaveLength(0);
  });

  it('metas somam os membros sem nenhum privado (nem os próprios)', async () => {
    const { ana, bia, caio } = await world();
    for (const u of [ana, bia]) {
      const rows = await fake.fin.expense.findMany({ where: (await scope.goalExpenses(u)) as never });
      expect(rows.map((r) => r.description).sort()).toEqual(['feira', 'mercado da semana']);
    }
    const solo = await fake.fin.expense.findMany({ where: (await scope.goalExpenses(caio)) as never });
    expect(solo.map((r) => r.description)).toEqual(['mercado do caio']);
    expect(await scope.budgetOwnerId(bia)).toBe(ana.id);
    expect(await scope.budgetOwnerId(caio)).toBe(caio.id);
  });

  it('depois de sair, ninguém vê mais os dados do outro', async () => {
    const { ana, bia } = await world();
    await service.leave(bia);
    expect(await visibleIds(await fresh(ana))).toEqual(['cinema sozinha', 'mercado da semana']);
    expect(await visibleIds(await fresh(bia))).toEqual(['feira', 'presente surpresa']);
    // Objeto de usuário desatualizado (ainda com householdId) também não vaza.
    expect(await visibleIds(bia)).toEqual(['feira', 'presente surpresa']);
  });

  it('acesso premium: membro herda do plano Família; Pro não se estende', async () => {
    const { ana, bia, caio, edu } = await world();
    expect(await scope.hasAccessFamily(bia, NOW)).toBe(true);
    expect(await scope.hasAccessFamily(edu, NOW)).toBe(true);
    expect(await scope.hasAccessFamily(caio, NOW)).toBe(false);
    await fake.base.raw.user.update({ where: { id: ana.id }, data: { plan: 'PRO' } as never });
    expect(await scope.hasAccessFamily(bia, NOW)).toBe(false);
  });
});

describe('isolamento: tools do assistente', () => {
  const registry = createFinanceRegistry();
  const ctx = (u: User): ToolContext => ({ user: u, db: fake.db, now: DateTime.fromJSDate(NOW, { zone: ZONE }), source: 'TEXT', hasAccess: true, family: scope });
  const call = async (u: User, name: string, input: object) => registry.execute({ id: 't', name, input }, ctx(u));

  it('listar_gastos mostra quem registrou e esconde privados dos outros', async () => {
    const { ana } = await world();
    const res = await call(ana, 'listar_gastos', { limite: 50 });
    const out = JSON.parse(res.content as string);
    expect(out.itens.map((i: { descricao: string; de?: string }) => [i.descricao, i.de ?? null]).sort()).toEqual([
      ['cinema sozinha', null],
      ['feira', 'Bia'],
      ['mercado da semana', null],
    ]);
    expect(res.content).not.toContain('presente surpresa');
  });

  it('resumo_periodo soma a família sem os privados dos outros', async () => {
    const { bia } = await world();
    const out = JSON.parse((await call(bia, 'resumo_periodo', { inicio: '2026-12-01', fim: '2026-12-31' })).content as string);
    expect(out.total_gastos).toBe('R$ 220,00'); // 50 + 70 (privado da própria Bia) + 100 (Ana)
    expect(out.escopo).toContain('família');
  });

  it('não edita nem exclui lançamento de outro membro; privado alheio nem é reconhecido', async () => {
    const { ana, e } = await world();
    const edit = await call(ana, 'editar_lancamento', { tipo: 'gasto', id: e.biaPublic.id, valor_centavos: 1 });
    expect(edit).toMatchObject({ is_error: true });
    expect(edit.content).toContain('outro membro');
    const del = await call(ana, 'excluir_lancamento', { tipo: 'gasto', id: e.biaPrivate.id });
    expect(del).toMatchObject({ is_error: true });
    expect(del.content).not.toContain('outro membro');
    const outsider = await call(ana, 'excluir_lancamento', { tipo: 'gasto', id: e.caio.id });
    expect(outsider.content).not.toContain('outro membro');
    expect(fake.fin.expense.rows.find((r) => r.id === e.biaPublic.id)).toMatchObject({ amountCents: 5000, deletedAt: null });
    expect(fake.fin.expense.rows.find((r) => r.id === e.biaPrivate.id)!.deletedAt).toBeNull();
  });
});

describe('isolamento: painel web', () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    app = await buildServer({ appSecret: 's', verifyToken: 'v', enqueueInbound: async () => {}, web: { db: fake.db, appUrl: APP, now: () => NOW } });
  });
  afterEach(() => app.close());

  async function login(u: User) {
    const link = await createLoginLink(fake.db, u.id, APP, NOW);
    const res = await app.inject({ method: 'POST', url: '/web/auth/consume', headers: { origin: APP, 'content-type': 'application/json' }, payload: { token: link.split('#t=')[1] } });
    return String(res.headers['set-cookie']).split(';')[0]!;
  }
  const get = (url: string, cookie: string) => app.inject({ method: 'GET', url, headers: { cookie } }).then((r) => r.json());

  it('lançamentos: autor marcado, privados alheios ausentes, edição só do próprio', async () => {
    const { ana, e } = await world();
    const cookie = await login(ana);
    const { entries } = await get('/web/entries?month=2026-12', cookie);
    expect(entries.map((x: { description: string; mine: boolean; memberName: string | null }) => [x.description, x.mine, x.memberName]).sort()).toEqual([
      ['cinema sozinha', true, null],
      ['feira', false, 'Bia'],
      ['mercado da semana', true, null],
    ]);
    const patch = await app.inject({ method: 'PATCH', url: `/web/entries/expense/${e.biaPublic.id}`, headers: { cookie, origin: APP, 'content-type': 'application/json' }, payload: { amountCents: 1 } });
    expect(patch.statusCode).toBe(404);
    const del = await app.inject({ method: 'DELETE', url: `/web/entries/expense/${e.biaPrivate.id}`, headers: { cookie, origin: APP } });
    expect(del.statusCode).toBe(404);
  });

  it('resumo e metas: mesmos números para os dois membros, sem privados nas metas', async () => {
    const { ana, bia, caio } = await world();
    await fake.fin.goal.create({ data: { userId: ana.id, category: 'MERCADO', monthlyLimitCents: 20000 } });
    const [ca, cb, cc] = [await login(ana), await login(bia), await login(caio)];
    const sa = await get('/web/summary?month=2026-12', ca);
    const sb = await get('/web/summary?month=2026-12', cb);
    expect(sa.expenseCents).toBe(17000); // 100 + 20 (privado dela) + 50
    expect(sb.expenseCents).toBe(22000); // 50 + 70 (privado dela) + 100
    expect(sa.goals).toEqual(sb.goals);
    expect(sa.goals[0]).toMatchObject({ category: 'MERCADO', spentCents: 15000 });
    expect((await get('/web/summary?month=2026-12', cc)).goals).toEqual([]);
    expect((await get('/web/me', cb)).family).toEqual([
      { name: 'Ana', isOwner: true, isMe: false },
      { name: 'Bia', isOwner: false, isMe: true },
    ]);
  });

  it('membro ajusta a meta da família (gravada no dono); quem é de fora não mexe', async () => {
    const { ana, bia, caio } = await world();
    const cb = await login(bia);
    await app.inject({ method: 'PUT', url: '/web/goals', headers: { cookie: cb, origin: APP, 'content-type': 'application/json' }, payload: { category: 'LAZER', monthlyLimitCents: 30000 } });
    const goal = fake.fin.goal.rows[0]!;
    expect(goal.userId).toBe(ana.id);
    const cc = await login(caio);
    const res = await app.inject({ method: 'DELETE', url: `/web/goals/${goal.id}`, headers: { cookie: cc, origin: APP } });
    expect(res.statusCode).toBe(404);
    expect(goal.deletedAt).toBeNull();
  });
});

describe('isolamento: resumo semanal', () => {
  it('cada membro recebe o total visível a ele; metas iguais e sem privados', async () => {
    const { ana, bia, caio } = await world();
    await fake.fin.goal.create({ data: { userId: ana.id, category: 'MERCADO', monthlyLimitCents: 14000 } });
    const sendTemplate = vi.fn(async (_u: { id: string }, _name: string, _params: string[]) => ({ ok: true as const, messageId: 'm' }));
    await runWeeklySummary({ db: fake.db, sendText: vi.fn() as never, sendTemplate, now: () => NOW });
    const byUser = new Map(sendTemplate.mock.calls.map((c) => [c[0].id, c[2]]));
    expect(byUser.get(ana.id)![1]).toBe('R$ 170,00');
    expect(byUser.get(bia.id)![1]).toBe('R$ 220,00');
    expect(byUser.get(caio.id)![1]).toBe('R$ 999,00');
    expect(byUser.get(ana.id)![4]).toBe('Mercado: limite estourado (R$ 150,00 de R$ 140,00)');
    expect(byUser.get(bia.id)![4]).toBe(byUser.get(ana.id)![4]);
    expect(byUser.get(ana.id)!.join(' ')).not.toContain('Presentes');
  });
});

describe('comandos no WhatsApp', () => {
  it('convidar → código; outro usuário manda o código e entra; dono é avisado', async () => {
    const ana = await user('Ana Paula', FAMILY_ACTIVE);
    const bia = await user('Bia');
    const notify = vi.fn(async () => {});
    const deps = { household: service, scope, notify };
    const inviteReply = await runFamilyCommand(ana, parseFamilyCommand('convidar', 'convidar')!, deps);
    const code = /\*(FAM-[A-Z2-9]{8})\*/.exec(inviteReply)![1]!;
    const cmd = parseFamilyCommand('', `  ${code.toLowerCase()} `)!;
    expect(cmd.kind).toBe('join');
    expect(await runFamilyCommand(bia, cmd, deps)).toBe(familyMsg.joined('Ana Paula'));
    expect(notify).toHaveBeenCalledWith(ana.id, familyMsg.memberJoined('Bia'));
    const status = await runFamilyCommand(await fresh(bia), { kind: 'status' }, deps);
    expect(status).toContain('Ana Paula — administra');
    expect(status).toContain('Bia (você)');
    expect(await runFamilyCommand(await fresh(bia), { kind: 'invite' }, deps)).toBe(familyMsg.error('not_owner'));
  });

  it('sair avisa quem fica e passa a administração', async () => {
    const { ana, bia } = await world();
    const notify = vi.fn(async () => {});
    expect(await runFamilyCommand(ana, { kind: 'leave' }, { household: service, scope, notify })).toBe(familyMsg.left);
    expect(notify).toHaveBeenCalledWith(bia.id, familyMsg.newOwner('Ana'));
  });

  it('código inválido e "família" sem família', async () => {
    const caio = await user('Caio');
    const deps = { household: service, scope, notify: vi.fn() };
    expect(await runFamilyCommand(caio, { kind: 'join', body: 'ABCD2345' }, deps)).toBe(familyMsg.error('invalid_code'));
    expect(await runFamilyCommand(caio, { kind: 'status' }, deps)).toBe(familyMsg.noFamily);
  });
});

describe('casos de borda da família', () => {
  it('convite em família encerrada → not_member; plano vencido → needs_family_plan', async () => {
    const { ana, davi } = await world();
    await fake.household.update({ where: { id: davi.householdId! }, data: { deletedAt: NOW } } as never);
    await expect(service.createInvite(davi)).rejects.toMatchObject({ code: 'not_member' });
    await fake.base.raw.user.update({ where: { id: ana.id }, data: { plan: 'FREE', subscriptionStatus: null } } as never);
    await expect(service.createInvite(await fresh(ana))).rejects.toMatchObject({ code: 'needs_family_plan' });
  });

  it('limite de convites abertos', async () => {
    const ana = await user('Ana', FAMILY_ACTIVE);
    for (let i = 0; i < 5; i++) await service.createInvite(await fresh(ana));
    await expect(service.createInvite(await fresh(ana))).rejects.toMatchObject({ code: 'too_many_invites' });
  });

  it('corridas: usuário desatualizado (já entrou em outra aba) não cria família nem entra em duas', async () => {
    const { davi, ana } = await world();
    await expect(service.createInvite({ ...davi, householdId: null })).rejects.toMatchObject({ code: 'already_member' });
    const { code } = await service.createInvite(ana);
    await expect(service.join({ ...davi, householdId: null }, codeBody(code))).rejects.toMatchObject({ code: 'already_member' });
    expect(fake.householdInvite.rows.find((r) => r.codeHash === hashInviteCode(codeBody(code)))!.usedAt).toBeNull();
  });

  it('convite de família já encerrada não vale', async () => {
    const ana = await user('Ana', FAMILY_ACTIVE);
    const { code } = await service.createInvite(ana);
    await fake.household.update({ where: { id: (await fresh(ana)).householdId! }, data: { deletedAt: NOW } } as never);
    await expect(service.join(await user('Bia'), codeBody(code))).rejects.toMatchObject({ code: 'invalid_code' });
  });

  it('sair duas vezes (estado desatualizado) → not_member; sem família → not_member', async () => {
    const { bia, caio } = await world();
    await service.leave(bia);
    await expect(service.leave(bia)).rejects.toMatchObject({ code: 'not_member' });
    await expect(service.leave(caio)).rejects.toBeInstanceOf(FamilyError);
  });
});

describe('comandos: parsing e mensagens', () => {
  it.each([
    ['familia', 'família', 'status'],
    ['membros', 'membros', 'status'],
    ['convidar', 'convidar', 'invite'],
    ['adicionar membro', 'adicionar membro', 'invite'],
    ['sair da familia', 'sair da família', 'leave'],
    ['entrar na familia fam-abcd2345', 'entrar na família FAM-ABCD2345', 'join'],
  ])('"%s" → %s', (cmd, raw, kind) => {
    expect(parseFamilyCommand(cmd, raw)?.kind).toBe(kind);
  });

  it('texto comum não é comando', () => {
    expect(parseFamilyCommand('mercado 50', 'mercado 50')).toBeNull();
  });

  it('nome ausente vira "Alguém"', () => {
    expect(familyMsg.memberJoined(null)).toContain('Alguém');
    expect(familyMsg.memberLeft('   ')).toContain('Alguém');
    expect(familyMsg.joined(undefined as never)).toContain('Alguém');
  });

  it('último membro sai pelo comando: família encerrada, ninguém avisado', async () => {
    const ana = await user('Ana', FAMILY_ACTIVE);
    await service.createInvite(ana);
    const notify = vi.fn(async () => {});
    expect(await runFamilyCommand(await fresh(ana), { kind: 'leave' }, { household: service, scope, notify })).toBe(familyMsg.dissolved);
    expect(notify).not.toHaveBeenCalled();
  });

  it('membro comum sai: os outros recebem "saiu", sem troca de administração', async () => {
    const ana = await user('Ana', FAMILY_ACTIVE);
    const { code } = await service.createInvite(ana);
    const bia = await user('Bia');
    await service.join(bia, codeBody(code));
    const notify = vi.fn(async () => {});
    expect(await runFamilyCommand(await fresh(bia), { kind: 'leave' }, { household: service, scope, notify })).toBe(familyMsg.left);
    expect(notify).toHaveBeenCalledWith(ana.id, familyMsg.memberLeft('Bia'));
  });

  it('erro que não é da família é relançado (não vira mensagem genérica silenciosa)', async () => {
    const boom = { ...service, createInvite: async () => { throw new Error('db fora'); } };
    await expect(runFamilyCommand(await user('X'), { kind: 'invite' }, { household: boom, scope, notify: vi.fn() })).rejects.toThrow('db fora');
  });
});
