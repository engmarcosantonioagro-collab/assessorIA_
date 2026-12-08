import { randomBytes } from 'node:crypto';
import type { User } from '@assessoria/db';
import { DateTime } from 'luxon';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { encrypt } from '../crypto.js';
import { isSendTime, MAX_ATTEMPTS, runMonthlyReport } from '../crons/monthly-report.js';
import { familyScope } from '../family/scope.js';
import { buildServer } from '../server.js';
import { createFakeWebDb } from '../test/fake-db.js';
import { createFinanceRegistry } from '../tools/finance.js';
import type { ToolContext } from '../tools/registry.js';
import { createLoginLink } from '../web/auth.js';
import { sendDocumentTemplate, type DocumentPayload } from '../whatsapp/send.js';
import { monthLabel, reportData } from './data.js';
import { buildPdf } from './pdf.js';
import { MONTHLY_REPORT_TEMPLATE, sendReport, type ReportDeps } from './send.js';

beforeAll(() => {
  process.env.ENCRYPTION_KEY = randomBytes(32).toString('base64');
});

const TZ = 'America/Campo_Grande';
const at = (iso: string) => DateTime.fromISO(iso, { zone: TZ }).toJSDate();
/** 01/12/2026 08:00 em Campo Grande. */
const DAY1_8AM = at('2026-12-01T08:00');
const APP = 'https://app.exemplo.com.br';

/** Texto de um PDF não comprimido (fontes padrão: strings em hex, WinAnsi). */
function pdfText(buf: Buffer): string {
  return [...buf.toString('latin1').matchAll(/<([0-9a-f]+)>/gi)].map((m) => Buffer.from(m[1]!, 'hex').toString('latin1')).join('');
}

async function world() {
  const w = createFakeWebDb();
  const db = w.db as unknown as Record<string, { create: (a: { data: Record<string, unknown> }) => Promise<Record<string, unknown>> }>;
  const mk = async (name: string, extra: Partial<User> = {}) =>
    (await db.user!.create({
      data: { name, phoneHash: `h-${name}`, phoneEnc: encrypt('5567999990000'), termsAcceptedAt: new Date('2026-01-01'), timezone: TZ, ...extra },
    })) as unknown as User;
  const pro = { plan: 'PRO', subscriptionStatus: 'ACTIVE', currentPeriodEnd: new Date('2027-01-01') } as Partial<User>;
  const exp = (u: User, cents: number, category: string, day: string, extra: Record<string, unknown> = {}) =>
    db.expense!.create({ data: { userId: u.id, amountCents: cents, category, description: `${category.toLowerCase()} ${day}`, paidAt: at(`${day}T12:00`), ...extra } });
  const inc = (u: User, cents: number, day: string) => db.income!.create({ data: { userId: u.id, amountCents: cents, category: 'SALARIO', description: 'salário', receivedAt: at(`${day}T12:00`) } });
  const scope = familyScope(w.db);
  const sentDocs: { userId: string; doc: DocumentPayload }[] = [];
  const templates: { userId: string; name: string; params: string[]; doc: DocumentPayload }[] = [];
  const deps = (now: Date): ReportDeps => ({
    db: w.db,
    scope,
    now: () => now,
    sendDocument: vi.fn(async (u, doc) => {
      sentDocs.push({ userId: u.id, doc });
      return { ok: true as const, messageId: 'd' };
    }),
    sendDocumentTemplate: vi.fn(async (u, name, params, doc) => {
      templates.push({ userId: u.id, name, params, doc });
      return { ok: true as const, messageId: 't' };
    }),
  });
  return { w, db, mk, pro, exp, inc, scope, deps, sentDocs, templates };
}

async function family(t: Awaited<ReturnType<typeof world>>) {
  const ana = await t.mk('Ana Souza', t.pro);
  const bia = await t.mk('Bia');
  const hh = await t.db.household!.create({ data: { ownerId: ana.id } });
  for (const [u, d] of [[ana, '2026-10-01'], [bia, '2026-10-02']] as const) {
    Object.assign(u, { householdId: hh.id, householdJoinedAt: new Date(d) });
    Object.assign(t.w.base.raw.user.rows.find((r) => r.id === u.id)!, { householdId: hh.id, householdJoinedAt: new Date(d) });
  }
  return { ana, bia };
}

describe('reportData', () => {
  it('totais, categorias, comparação, metas e maiores gastos no escopo da família (sem privados dos outros)', async () => {
    const t = await world();
    const { ana, bia } = await family(t);
    await t.exp(ana, 120000, 'MORADIA', '2026-11-05');
    await t.exp(ana, 30000, 'MERCADO', '2026-11-10');
    await t.exp(bia, 20000, 'MERCADO', '2026-11-12');
    await t.exp(bia, 99900, 'LAZER', '2026-11-13', { private: true }); // privado da Bia: fora
    await t.exp(ana, 5000, 'LAZER', '2026-11-14', { private: true }); // privado da Ana: entra no total dela, fora da meta
    await t.exp(ana, 1, 'OUTROS', '2026-11-15', { deletedAt: new Date() });
    await t.exp(ana, 100000, 'MORADIA', '2026-10-05');
    await t.exp(ana, 7777, 'MERCADO', '2026-12-01');
    await t.inc(ana, 500000, '2026-11-05');
    await t.db.goal!.create({ data: { userId: ana.id, category: 'MERCADO', monthlyLimitCents: 40000 } });
    await t.db.goal!.create({ data: { userId: ana.id, category: null, monthlyLimitCents: 150000 } });
    await t.db.recurring!.create({
      data: { userId: ana.id, normDesc: 'netflix', description: 'Netflix', category: 'ASSINATURAS', periodDays: 30, amountCents: 5590, lastAmountCents: 5590, occurrences: 3, lastSeenAt: new Date(), nextAt: new Date() },
    });

    const d = await reportData({ db: t.w.db, scope: t.scope }, ana, '2026-11', DAY1_8AM);
    expect(d).toMatchObject({
      month: '2026-11',
      monthLabel: 'Novembro de 2026',
      partial: false,
      familyMembers: 2,
      expenseCents: 175000,
      incomeCents: 500000,
      balanceCents: 325000,
      previousExpenseCents: 100000,
      expenseCount: 4,
      recurringMonthlyCents: 5590,
    });
    expect(d.expensesByCategory.map((c) => [c.label, c.cents, c.pct])).toEqual([
      ['Moradia', 120000, 69],
      ['Mercado', 50000, 29],
      ['Lazer', 5000, 3],
    ]);
    expect(d.goals).toEqual([
      { label: 'Mercado', limitCents: 40000, spentCents: 50000, pct: 125, status: 'exceeded' },
      { label: 'Total do mês', limitCents: 150000, spentCents: 170000, pct: 113, status: 'exceeded' },
    ]);
    expect(d.topExpenses[0]).toMatchObject({ day: '05/11', cents: 120000, author: null });
    expect(d.topExpenses.find((e) => e.cents === 20000)!.author).toBe('Bia');

    // A Bia não vê o privado da Ana.
    const forBia = await reportData({ db: t.w.db, scope: t.scope }, bia, '2026-11', DAY1_8AM);
    expect(forBia.expenseCents).toBe(120000 + 30000 + 20000 + 99900);
    expect(forBia.recurrings).toEqual([]);
  });

  it('mês corrente sai parcial; rótulo do mês em pt-BR', async () => {
    const t = await world();
    const ana = await t.mk('Ana');
    const d = await reportData({ db: t.w.db }, ana, '2026-12', at('2026-12-08T10:00'));
    expect(d.partial).toBe(true);
    expect(monthLabel('2026-03')).toBe('Março de 2026');
  });
});

describe('buildPdf', () => {
  it('gera um PDF A4 com o conteúdo do relatório', async () => {
    const t = await world();
    const ana = await t.mk('Ana Souza');
    await t.exp(ana, 52345, 'MERCADO', '2026-11-10');
    await t.inc(ana, 300000, '2026-11-05');
    const data = await reportData({ db: t.w.db }, ana, '2026-11', DAY1_8AM);
    const pdf = await buildPdf(data, { compress: false });
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.toString('latin1')).toContain('/MediaBox [0 0 595.28 841.89]');
    const text = pdfText(pdf);
    for (const s of ['Novembro de 2026', 'Ana Souza', 'R$ 523,45', 'R$ 3.000,00', 'Gastos por categoria', 'Mercado', 'Maiores gastos', 'página 1 de 1']) {
      expect(text.replace(/ /g, ' '), s).toContain(s);
    }
    // Comprimido por padrão (menor), também válido.
    const small = await buildPdf(data);
    expect(small.subarray(0, 5).toString()).toBe('%PDF-');
    expect(small.length).toBeLessThan(pdf.length);
  });

  it('mês vazio e muitas categorias não quebram', async () => {
    const t = await world();
    const ana = await t.mk('Ana');
    expect(pdfText(await buildPdf(await reportData({ db: t.w.db }, ana, '2026-11', DAY1_8AM), { compress: false }))).toContain('Nenhum lançamento');
    const cats = ['ALIMENTACAO', 'MERCADO', 'TRANSPORTE', 'MORADIA', 'CONTAS', 'SAUDE', 'EDUCACAO', 'LAZER', 'VESTUARIO', 'PETS'];
    for (const [i, c] of cats.entries()) await t.exp(ana, 1000 * (i + 1), c, '2026-11-10');
    const text = pdfText(await buildPdf(await reportData({ db: t.w.db }, ana, '2026-11', DAY1_8AM), { compress: false }));
    expect(text).toContain('Outras');
  });
});

describe('sendReport', () => {
  it('dentro da janela: documento PDF; fora: template com o PDF no cabeçalho; vazio: não envia', async () => {
    const t = await world();
    const inWindow = await t.mk('Ana', { lastInboundAt: at('2026-11-30T20:00') });
    const outWindow = await t.mk('Bruno', { lastInboundAt: at('2026-11-01T10:00') });
    const empty = await t.mk('Caio', { lastInboundAt: at('2026-11-30T20:00') });
    for (const u of [inWindow, outWindow]) await t.exp(u, 10000, 'MERCADO', '2026-11-10');

    expect(await sendReport(inWindow, '2026-11', t.deps(DAY1_8AM))).toMatchObject({ ok: true, via: 'document' });
    expect(t.sentDocs[0]!.doc).toMatchObject({ filename: 'relatorio-2026-11.pdf', mimeType: 'application/pdf', caption: '📄 Relatório de novembro de 2026.' });
    expect(t.sentDocs[0]!.doc.data.subarray(0, 5).toString()).toBe('%PDF-');

    expect(await sendReport(outWindow, '2026-11', t.deps(DAY1_8AM))).toMatchObject({ ok: true, via: 'template' });
    expect(t.templates[0]).toMatchObject({ name: MONTHLY_REPORT_TEMPLATE, params: ['Bruno', 'novembro de 2026', 'R$ 100,00', '-R$ 100,00'] });
    expect(t.templates[0]!.params.every((p) => !p.includes('\n'))).toBe(true);

    expect(await sendReport(empty, '2026-11', t.deps(DAY1_8AM))).toMatchObject({ ok: false, reason: 'empty' });
    expect(t.sentDocs).toHaveLength(1);
  });

  it('sendDocumentTemplate: sobe em /media e manda template com cabeçalho DOCUMENT', async () => {
    const calls: { url: string; body: unknown }[] = [];
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, body: init.body });
      return new Response(JSON.stringify(url.endsWith('/media') ? { id: 'MID' } : { messages: [{ id: 'w1' }] }), { status: 200 });
    });
    const u = { id: 'u1', phoneEnc: encrypt('5567999990000'), lastInboundAt: null };
    const res = await sendDocumentTemplate(u, 'relatorio_mensal', ['Ana', 'novembro de 2026'], { data: Buffer.from('%PDF-'), filename: 'relatorio-2026-11.pdf', mimeType: 'application/pdf' }, {
      config: { apiVersion: 'v21.0', phoneNumberId: 'P', accessToken: 'x' },
      fetch: fetchMock as never,
    });
    expect(res).toEqual({ ok: true, messageId: 'w1' });
    expect(calls[0]!.url).toBe('https://graph.facebook.com/v21.0/P/media');
    expect(((calls[0]!.body as FormData).get('file') as File).type).toBe('application/pdf');
    expect(JSON.parse(calls[1]!.body as string).template).toEqual({
      name: 'relatorio_mensal',
      language: { code: 'pt_BR' },
      components: [
        { type: 'header', parameters: [{ type: 'document', document: { id: 'MID', filename: 'relatorio-2026-11.pdf' } }] },
        { type: 'body', parameters: [{ type: 'text', text: 'Ana' }, { type: 'text', text: 'novembro de 2026' }] },
      ],
    });
  });
});

describe('runMonthlyReport', () => {
  it('dia 1 a partir das 08:00 no fuso do usuário', () => {
    expect(isSendTime({ timezone: TZ }, at('2026-12-01T07:59'))).toBe(false);
    expect(isSendTime({ timezone: TZ }, DAY1_8AM)).toBe(true);
    expect(isSendTime({ timezone: TZ }, at('2026-12-01T23:30'))).toBe(true);
    expect(isSendTime({ timezone: TZ }, at('2026-12-02T08:00'))).toBe(false);
    // 08:00 em Rio Branco (UTC-5) é 09:00 em Campo Grande.
    expect(isSendTime({ timezone: 'America/Rio_Branco' }, at('2026-12-01T08:30'))).toBe(false);
    expect(isSendTime({ timezone: 'America/Rio_Branco' }, at('2026-12-01T09:00'))).toBe(true);
  });

  it('envia o mês anterior uma vez por usuário; respeita premium, opt-out e mês vazio', async () => {
    const t = await world();
    const ana = await t.mk('Ana', t.pro);
    const free = await t.mk('Free');
    const off = await t.mk('Off', { ...t.pro, monthlyReportEnabled: false });
    const vazio = await t.mk('Vazio', t.pro);
    for (const u of [ana, free, off]) await t.exp(u, 10000, 'MERCADO', '2026-11-10');

    expect(await runMonthlyReport({ ...t.deps(at('2026-12-01T07:40')), db: t.w.db })).toMatchObject({ sent: 0 });
    expect(await runMonthlyReport({ ...t.deps(DAY1_8AM), db: t.w.db, batchSize: 2 })).toEqual({ sent: 1, empty: 1, failed: 0, skipped: 1 });
    expect(t.templates.map((x) => x.userId)).toEqual([ana.id]);
    expect(t.templates[0]!.doc.filename).toBe('relatorio-2026-11.pdf');
    expect(t.w.monthlyReport.rows.map((r) => [r.userId, r.month, r.status, r.error ?? null])).toEqual([
      [ana.id, '2026-11', 'SENT', null],
      [vazio.id, '2026-11', 'SENT', 'empty'],
    ]);

    // Próximas execuções do dia (de hora em hora) não reenviam.
    expect(await runMonthlyReport({ ...t.deps(at('2026-12-01T09:40')), db: t.w.db })).toMatchObject({ sent: 0 });
    expect(t.templates).toHaveLength(1);
  });

  it('membro da família com plano Família do dono recebe', async () => {
    const t = await world();
    const { ana, bia } = await family(t);
    Object.assign(t.w.base.raw.user.rows.find((r) => r.id === ana.id)!, { plan: 'FAMILY' });
    await t.exp(bia, 10000, 'MERCADO', '2026-11-10');
    await runMonthlyReport({ ...t.deps(DAY1_8AM), db: t.w.db });
    expect(t.templates.map((x) => x.userId).sort()).toEqual([ana.id, bia.id].sort());
  });

  it('falha de envio: tenta de novo nas horas seguintes, até o limite', async () => {
    const t = await world();
    const ana = await t.mk('Ana', t.pro);
    await t.exp(ana, 10000, 'MERCADO', '2026-11-10');
    const failing = vi.fn(async () => ({ ok: false as const, reason: 'api_error' as const, status: 500, error: 'x' }));
    const run = (iso: string, send: ReportDeps['sendDocumentTemplate'] = failing) => runMonthlyReport({ ...t.deps(at(iso)), sendDocumentTemplate: send, db: t.w.db });

    expect(await run('2026-12-01T08:40')).toMatchObject({ failed: 1 });
    expect(t.w.monthlyReport.rows[0]).toMatchObject({ status: 'FAILED', attempts: 1, error: 'api_error' });
    expect(await run('2026-12-01T09:40')).toMatchObject({ failed: 1 });
    expect(await run('2026-12-01T10:40')).toMatchObject({ failed: 1 });
    expect(t.w.monthlyReport.rows[0]!.attempts).toBe(MAX_ATTEMPTS);
    expect(await run('2026-12-01T11:40', vi.fn(async () => ({ ok: true as const, messageId: 'x' })))).toMatchObject({ sent: 0, failed: 0 });
    expect(failing).toHaveBeenCalledTimes(MAX_ATTEMPTS);
  });

  it('recupera da falha na tentativa seguinte', async () => {
    const t = await world();
    const ana = await t.mk('Ana', t.pro);
    await t.exp(ana, 10000, 'MERCADO', '2026-11-10');
    const once = vi.fn().mockResolvedValueOnce({ ok: false, reason: 'api_error', status: 500, error: 'x' }).mockResolvedValue({ ok: true, messageId: 'y' });
    await runMonthlyReport({ ...t.deps(DAY1_8AM), sendDocumentTemplate: once, db: t.w.db });
    await runMonthlyReport({ ...t.deps(at('2026-12-01T09:40')), sendDocumentTemplate: once, db: t.w.db });
    expect(t.w.monthlyReport.rows[0]).toMatchObject({ status: 'SENT', attempts: 2 });
  });
});

describe('tools relatorio_pdf / config_relatorio', () => {
  async function setup(hasAccess = true) {
    const t = await world();
    const ana = await t.mk('Ana', t.pro);
    const send = vi.fn(async (u: User, month: string) => sendReport(u, month, t.deps(at('2026-12-08T10:00'))));
    const ctx: ToolContext = { user: ana, db: t.w.db, now: DateTime.fromJSDate(at('2026-12-08T10:00'), { zone: TZ }), source: 'TEXT', hasAccess, report: { send } };
    const reg = createFinanceRegistry();
    const call = async (name: string, input: unknown) => {
      const r = await reg.execute({ id: 't', name, input }, ctx);
      return { error: !!r.is_error, body: r.is_error ? String(r.content) : JSON.parse(r.content as string) };
    };
    return { t, ana, send, call };
  }

  it('ficam no fim da lista de tools (prompt cache)', () => {
    expect(createFinanceRegistry().names().slice(-2)).toEqual(['relatorio_pdf', 'config_relatorio']);
  });

  it('sem mês: mês anterior; envia o PDF', async () => {
    const { t, ana, send, call } = await setup();
    await t.exp(ana, 10000, 'MERCADO', '2026-11-10');
    const r = await call('relatorio_pdf', {});
    expect(r.body).toMatchObject({ enviado: true, mes: 'Novembro de 2026', arquivo: 'relatorio-2026-11.pdf', parcial: false });
    expect(send).toHaveBeenCalledWith(ana, '2026-11');
  });

  it('mês atual (parcial), futuro, inválido e vazio', async () => {
    const { t, ana, call } = await setup();
    await t.exp(ana, 10000, 'MERCADO', '2026-12-03');
    expect((await call('relatorio_pdf', { mes: '2026-12' })).body).toMatchObject({ parcial: true });
    expect(await call('relatorio_pdf', { mes: '2027-01' })).toMatchObject({ error: true });
    expect(await call('relatorio_pdf', { mes: '2026-13' })).toMatchObject({ error: true });
    const empty = await call('relatorio_pdf', { mes: '2026-06' });
    expect(empty.error).toBe(true);
    expect(empty.body).toContain('Não há lançamentos em junho de 2026');
  });

  it('é premium (bloqueada no registry sem acesso)', async () => {
    const { send, call } = await setup(false);
    expect((await call('relatorio_pdf', {})).error).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  it('config_relatorio liga e desliga o envio automático', async () => {
    const { t, ana, call } = await setup();
    expect((await call('config_relatorio', { automatico: false })).body).toEqual({ relatorio_automatico: 'desligado' });
    expect(t.w.base.raw.user.rows.find((u) => u.id === ana.id)!.monthlyReportEnabled).toBe(false);
    await call('config_relatorio', { automatico: true });
    expect(t.w.base.raw.user.rows.find((u) => u.id === ana.id)!.monthlyReportEnabled).toBe(true);
  });
});

describe('GET /web/report/:month.pdf', () => {
  async function server(extra: Partial<User> = {}) {
    const t = await world();
    const ana = await t.mk('Ana', { ...t.pro, ...extra });
    await t.exp(ana, 10000, 'MERCADO', '2026-11-10');
    const now = at('2026-12-08T10:00');
    const app = await buildServer({ appSecret: 's', verifyToken: 'v', enqueueInbound: async () => {}, web: { db: t.w.db, appUrl: APP, now: () => now } });
    const link = await createLoginLink(t.w.db, ana.id, APP, now);
    const res = await app.inject({ method: 'POST', url: '/web/auth/consume', headers: { origin: APP, 'content-type': 'application/json' }, payload: { token: link.split('#t=')[1] } });
    const cookie = String(res.headers['set-cookie']).split(';')[0]!;
    const get = (url: string, withCookie = true) => app.inject({ method: 'GET', url, headers: withCookie ? { cookie } : {} });
    return { app, get };
  }

  it('baixa o PDF do mês', async () => {
    const { app, get } = await server();
    const res = await get('/web/report/2026-11.pdf');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toBe('attachment; filename="relatorio-2026-11.pdf"');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');
    await app.close();
  });

  it('exige sessão, plano Pro e mês válido (não futuro)', async () => {
    const { app, get } = await server();
    expect((await get('/web/report/2026-11.pdf', false)).statusCode).toBe(401);
    expect((await get('/web/report/2026-1.pdf')).statusCode).toBe(400);
    expect((await get('/web/report/2027-01.pdf')).statusCode).toBe(400);
    expect((await get('/web/report/2026-11')).statusCode).toBe(404);
    await app.close();
    const free = await server({ plan: 'FREE', subscriptionStatus: 'NONE', currentPeriodEnd: null });
    expect((await free.get('/web/report/2026-11.pdf')).statusCode).toBe(403);
    await free.app.close();
  });
});
