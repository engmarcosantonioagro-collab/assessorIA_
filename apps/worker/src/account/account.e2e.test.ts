/**
 * Ponta a ponta: mensagens entram por processInbound (como na fila "inbound"), com banco em memória
 * que respeita chaves estrangeiras, Stripe e WhatsApp simulados.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { User } from '@assessoria/db';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { encrypt, hashPhone } from '../crypto.js';
import { createHouseholdService } from '../family/household.js';
import { familyScope } from '../family/scope.js';
import { processInbound, type ProcessDeps } from '../inbound/process.js';
import { createFakeWebDb } from '../test/fake-db.js';
import { asStripe, PRICES, signedEvent, stripeMock, subscription, WEBHOOK_SECRET } from '../test/stripe.js';
import { handleStripeWebhook } from '../billing/webhook.js';
import type { InboundJob } from '../whatsapp/payload.js';
import { sendDocument } from '../whatsapp/send.js';
import { accountMsg } from './commands.js';
import { centsToDecimal, csvCell, type DocumentFile } from './export.js';
import { createMemoryAccountStore } from './store.js';

beforeAll(() => {
  process.env.ENCRYPTION_KEY = randomBytes(32).toString('base64');
  process.env.PHONE_HASH_KEY = randomBytes(32).toString('base64');
});

const NOW = new Date('2026-12-08T15:00:00Z');
const ANA = '5567999990001';
const BIA = '5567999990002';

let seq = 0;
function textJob(from: string, body: string): InboundJob {
  const id = `wamid.acc.${++seq}`;
  return { messageId: id, from, profileName: 'X', timestamp: '1', type: 'text', message: { id, from, timestamp: '1', type: 'text', text: { body } } };
}

async function world(opts: { stripe?: ReturnType<typeof stripeMock> | null } = {}) {
  const w = createFakeWebDb();
  const db = w.db as unknown as Record<string, { create: (a: { data: Record<string, unknown> }) => Promise<Record<string, unknown>>; rows: Record<string, unknown>[] }>;
  const mkUser = async (phone: string, name: string, extra: Partial<User> = {}) =>
    (await db.user!.create({
      data: {
        phoneEnc: encrypt(phone),
        phoneHash: hashPhone(phone),
        name,
        onboardingStep: 'DONE',
        termsVersion: '2026-12-01',
        termsAcceptedAt: new Date('2026-11-01'),
        lastInboundAt: NOW,
        ...extra,
      },
    })) as unknown as User;

  const sent: { userId: string; text: string }[] = [];
  const docs: { userId: string; doc: DocumentFile }[] = [];
  const notified: { userId: string; text: string }[] = [];
  const handled: string[] = [];
  const stripe = opts.stripe === null ? undefined : (opts.stripe ?? stripeMock(subscription({ status: 'active' })));
  const store = createMemoryAccountStore();
  const purged: string[] = [];
  const household = createHouseholdService(w.db, { now: () => NOW });
  const scope = familyScope(w.db);
  const sendDoc = vi.fn(async (u: { id: string }, doc: DocumentFile) => {
    docs.push({ userId: u.id, doc });
    return { ok: true as const, messageId: 'd' };
  });

  const deps = (): ProcessDeps => ({
    db: w.db,
    sendText: async (u, text) => {
      sent.push({ userId: u.id, text });
      return { ok: true, messageId: 'm' };
    },
    terms: { version: '2026-12-01', termsUrl: 'https://ex.com/t', privacyUrl: 'https://ex.com/p' },
    handlers: {
      text: vi.fn(async ({ job }) => {
        handled.push((job.message as { text: { body: string } }).text.body);
      }),
      audio: vi.fn(),
      image: vi.fn(),
      document: vi.fn(),
    },
    now: () => NOW,
    family: { household, scope, notify: async (userId, text) => void notified.push({ userId, text }), now: () => NOW },
    account: {
      db: w.db,
      store,
      sendDocument: sendDoc,
      stripe: stripe ? asStripe(stripe) : undefined,
      household,
      notifyMember: async (userId, text) => void notified.push({ userId, text }),
      purgeCache: async (userId) => void purged.push(userId),
      now: () => NOW,
      generateCode: () => '4821',
    },
  });
  const say = (from: string, body: string) => processInbound(textJob(from, body), deps());
  const lastTo = (u: User) => sent.filter((s) => s.userId === u.id).at(-1)?.text ?? '';
  const rows = (name: string) => db[name]!.rows;
  const add = (name: string, data: Record<string, unknown>) => db[name]!.create({ data });
  return { w, mkUser, say, sent, docs, notified, handled, stripe, store, purged, lastTo, rows, add, sendDoc };
}

async function seedData(t: Awaited<ReturnType<typeof world>>, u: User, tag = '') {
  await t.add('expense', { userId: u.id, amountCents: 5230, category: 'MERCADO', description: `mercado${tag}`, paidAt: new Date('2026-12-02T15:00:00Z') });
  await t.add('expense', { userId: u.id, amountCents: 1800, category: 'TRANSPORTE', description: '=HYPERLINK("x")', paidAt: new Date('2026-12-01T03:30:00Z') });
  await t.add('expense', { userId: u.id, amountCents: 999, category: 'OUTROS', description: 'apagado', paidAt: new Date('2026-11-20T15:00:00Z'), deletedAt: new Date('2026-11-21') });
  await t.add('income', { userId: u.id, amountCents: 350000, category: 'SALARIO', description: 'salário; dezembro', receivedAt: new Date('2026-12-05T15:00:00Z') });
  await t.add('goal', { userId: u.id, category: 'MERCADO', monthlyLimitCents: 80000 });
  await t.add('recurring', {
    userId: u.id, normDesc: `netflix${tag}`, description: 'Netflix', category: 'ASSINATURAS', periodDays: 30, amountCents: 5590, lastAmountCents: 5590,
    occurrences: 3, lastSeenAt: new Date('2026-11-08T16:00:00Z'), nextAt: new Date('2026-12-08T16:00:00Z'),
  });
  await t.add('categoryCache', { userId: u.id, kind: 'EXPENSE', normDesc: `mercado${tag}`, category: 'MERCADO' });
  await t.add('webSession', { userId: u.id, tokenHash: `s-${u.id}`, expiresAt: new Date('2027-01-01') });
  await t.add('webLoginToken', { userId: u.id, tokenHash: `t-${u.id}`, expiresAt: new Date('2026-12-08T15:10:00Z') });
}

const USER_TABLES = ['expense', 'income', 'goal', 'recurring', 'categoryCache', 'webSession', 'webLoginToken'];

describe('"meus dados"', () => {
  it('envia JSON completo e CSV dos lançamentos ativos, só com dados do próprio usuário', async () => {
    const t = await world();
    const ana = await t.mkUser(ANA, 'Ana Souza');
    const bia = await t.mkUser(BIA, 'Bia');
    await seedData(t, ana);
    await seedData(t, bia, '-bia');

    await t.say(ANA, 'Meus dados');
    expect(t.docs.map((d) => d.doc.filename)).toEqual(['meus-dados-2026-12-08.json', 'lancamentos-2026-12-08.csv']);
    expect(t.docs.every((d) => d.userId === ana.id && d.doc.mimeType === 'text/plain')).toBe(true);
    expect(t.lastTo(ana)).toBe(accountMsg.exportDone({ gastos: 2, receitas: 1 }));
    expect(t.handled).toEqual([]); // não foi para a IA

    const json = JSON.parse(t.docs[0]!.doc.data.toString('utf8'));
    expect(json.conta).toMatchObject({ id: ana.id, nome: 'Ana Souza', telefone: ANA, plano: 'FREE' });
    expect(json.gastos).toHaveLength(3); // inclui o excluído logicamente, marcado
    expect(json.gastos.find((g: { descricao: string }) => g.descricao === 'apagado').excluido_em).toBeTruthy();
    // 01/12 03:30 UTC é 30/11 no fuso de Campo Grande.
    expect(json.gastos.find((g: { valor_centavos: number }) => g.valor_centavos === 1800).data).toBe('2026-11-30');
    expect(json.receitas[0]).toMatchObject({ valor_centavos: 350000, categoria: 'SALARIO' });
    expect(json.metas).toHaveLength(1);
    expect(json.recorrentes[0]).toMatchObject({ descricao: 'Netflix', valor_centavos: 5590 });
    expect(json.categorias_aprendidas).toEqual([{ tipo: 'EXPENSE', descricao_normalizada: 'mercado', categoria: 'MERCADO' }]);
    const text = t.docs[0]!.doc.data.toString('utf8');
    expect(text).not.toContain('-bia');
    expect(text).not.toContain('phoneHash');
    expect(text).not.toContain('tokenHash');

    const csv = t.docs[1]!.doc.data.toString('utf8');
    expect(csv.startsWith('﻿tipo;data;valor;categoria;descricao;privado;origem\r\n')).toBe(true);
    const lines = csv.slice(1).trim().split('\r\n');
    expect(lines).toEqual([
      'tipo;data;valor;categoria;descricao;privado;origem',
      `gasto;2026-11-30;18,00;TRANSPORTE;"'=HYPERLINK(""x"")";não;TEXT`,
      'gasto;2026-12-02;52,30;MERCADO;mercado;não;TEXT',
      'receita;2026-12-05;3500,00;SALARIO;"salário; dezembro";não;TEXT',
    ]);
  });

  it('limita pedidos seguidos e libera de novo se o envio falhar', async () => {
    const t = await world();
    const ana = await t.mkUser(ANA, 'Ana');
    t.sendDoc.mockResolvedValueOnce({ ok: false, reason: 'outside_window' } as never);
    await t.say(ANA, 'meus dados');
    expect(t.lastTo(ana)).toBe(accountMsg.exportError);
    await t.say(ANA, 'exportar meus dados');
    expect(t.lastTo(ana)).toBe(accountMsg.exportDone({ gastos: 0, receitas: 0 }));
    await t.say(ANA, 'meus dados');
    expect(t.lastTo(ana)).toBe(accountMsg.exportCooldown);
  });

  it('helpers de CSV: centavos sem float, separador e fórmulas', () => {
    expect(centsToDecimal(5)).toBe('0,05');
    expect(centsToDecimal(123456)).toBe('1234,56');
    expect(centsToDecimal(-1999)).toBe('-19,99');
    expect(csvCell('+5511')).toBe("'+5511");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvCell('a;b')).toBe('"a;b"');
    expect(csvCell('linha\nnova')).toBe('"linha\nnova"');
    expect(csvCell(12)).toBe('12');
  });
});

describe('sendDocument (WhatsApp Cloud API)', () => {
  const config = { apiVersion: 'v21.0', phoneNumberId: 'PNID', accessToken: 'tok' };
  it('sobe o arquivo da memória e envia como documento', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(url.endsWith('/media') ? { id: 'MEDIA1' } : { messages: [{ id: 'wamid.out' }] }), { status: 200 });
    });
    const u = { id: 'u1', phoneEnc: encrypt(ANA), lastInboundAt: NOW };
    const res = await sendDocument(u, { data: Buffer.from('{}'), filename: 'meus-dados.json', mimeType: 'text/plain', caption: 'c' }, { config, fetch: fetchMock as never, now: () => NOW });
    expect(res).toEqual({ ok: true, messageId: 'wamid.out' });
    expect(calls[0]!.url).toBe('https://graph.facebook.com/v21.0/PNID/media');
    const form = calls[0]!.init.body as FormData;
    expect(form.get('messaging_product')).toBe('whatsapp');
    expect((form.get('file') as File).name).toBe('meus-dados.json');
    const msg = JSON.parse(calls[1]!.init.body as string);
    expect(msg).toMatchObject({ to: ANA, type: 'document', document: { id: 'MEDIA1', filename: 'meus-dados.json', caption: 'c' } });
  });

  it('fora da janela de 24h não chama a API', async () => {
    const fetchMock = vi.fn();
    const u = { id: 'u1', phoneEnc: encrypt(ANA), lastInboundAt: new Date('2026-12-01') };
    expect(await sendDocument(u, { data: Buffer.from('x'), filename: 'a.csv', mimeType: 'text/plain' }, { config, fetch: fetchMock as never, now: () => NOW })).toEqual({ ok: false, reason: 'outside_window' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('"excluir conta"', () => {
  async function proUser(t: Awaited<ReturnType<typeof world>>, phone = ANA, name = 'Ana', extra: Partial<User> = {}) {
    return t.mkUser(phone, name, { plan: 'PRO', subscriptionStatus: 'ACTIVE', stripeCustomerId: `cus_${name}`, stripeSubscriptionId: `sub_${name}`, ...extra });
  }

  it('confirmação dupla → apaga tudo em cascata, cancela o Stripe e preserva os outros usuários', async () => {
    const t = await world();
    const ana = await proUser(t);
    const bia = await t.mkUser(BIA, 'Bia');
    await seedData(t, ana);
    await seedData(t, bia, '-bia');

    await t.say(ANA, 'Excluir conta');
    expect(t.lastTo(ana)).toContain('⚠️ *Excluir conta*');
    expect(t.lastTo(ana)).toContain('assinatura *Pro* será cancelada');
    expect(t.rows('user')).toHaveLength(2);

    await t.say(ANA, 'excluir');
    expect(t.lastTo(ana)).toBe(accountMsg.deleteCode('4821'));
    expect(t.rows('user')).toHaveLength(2);

    await t.say(ANA, '4821');
    expect(t.lastTo(ana)).toMatch(/Sua conta foi excluída.*Ana\. A assinatura foi cancelada/s);
    expect(t.stripe!.subscriptions.cancel).toHaveBeenCalledWith('sub_Ana', { invoice_now: false, prorate: false }, { idempotencyKey: `delete-account:${ana.id}` });
    expect(t.stripe!.customers.del).toHaveBeenCalledWith('cus_Ana');
    expect(t.purged).toEqual([ana.id]);

    expect(t.rows('user').map((u) => u.id)).toEqual([bia.id]);
    for (const table of USER_TABLES) {
      expect(t.rows(table).some((r) => r.userId === ana.id), table).toBe(false);
      expect(t.rows(table).some((r) => r.userId === bia.id), table).toBe(true);
    }
    expect(t.handled).toEqual([]);

    // Voltar depois: é um usuário novo, do zero (onboarding).
    await t.say(ANA, 'oi');
    const again = t.rows('user').find((u) => u.phoneHash === hashPhone(ANA))!;
    expect(again.id).not.toBe(ana.id);
    expect(again.onboardingStep).not.toBe('DONE');
  });

  it('webhook do Stripe que chega depois da exclusão não recria nada', async () => {
    const t = await world();
    const ana = await proUser(t);
    await t.say(ANA, 'excluir conta');
    await t.say(ANA, 'EXCLUIR');
    await t.say(ANA, '4821');
    expect(t.rows('user')).toHaveLength(0);

    const sub = subscription({ id: 'sub_Ana', customer: 'cus_Ana', status: 'canceled', metadata: { userId: ana.id, plan: 'PRO' } }, { price: { id: PRICES.PRO } });
    const evt = signedEvent('customer.subscription.deleted', sub);
    const res = await handleStripeWebhook(evt.raw, evt.signature, {
      stripe: asStripe(stripeMock(sub)), webhookSecret: WEBHOOK_SECRET, db: t.w.db, prices: PRICES,
      sendText: vi.fn(), sendTemplate: vi.fn(),
    });
    expect(res.status).toBe(200);
    expect(t.rows('user')).toHaveLength(0);
  });

  it('qualquer outra mensagem cancela e é atendida normalmente; "não" só cancela; código errado cancela', async () => {
    const t = await world();
    const ana = await t.mkUser(ANA, 'Ana');

    await t.say(ANA, 'excluir conta');
    await t.say(ANA, 'mercado 50');
    expect(t.sent.slice(-1)[0]!.text).toBe(accountMsg.deleteCancelled);
    expect(t.handled).toEqual(['mercado 50']);
    expect(await t.store.getDeletion(ana.id)).toBeNull();

    await t.say(ANA, 'excluir conta');
    await t.say(ANA, 'não');
    expect(t.lastTo(ana)).toBe(accountMsg.deleteCancelled);
    expect(t.handled).toEqual(['mercado 50']);

    await t.say(ANA, 'excluir conta');
    await t.say(ANA, 'EXCLUIR');
    await t.say(ANA, '1234');
    expect(t.lastTo(ana)).toBe(accountMsg.deleteCancelled);
    // "1234" não é comando: segue para a IA.
    expect(t.handled).toEqual(['mercado 50', '1234']);
    // O código antigo não vale mais.
    await t.say(ANA, '4821');
    expect(t.rows('user')).toHaveLength(1);
  });

  it('"EXCLUIR" sem pedido em andamento não apaga nada', async () => {
    const t = await world();
    await t.mkUser(ANA, 'Ana');
    await t.say(ANA, 'excluir');
    await t.say(ANA, '4821');
    expect(t.rows('user')).toHaveLength(1);
    expect(t.handled).toEqual(['excluir', '4821']);
  });

  it('dono da família: posse e metas passam ao membro mais antigo, que é avisado; a família continua', async () => {
    const t = await world();
    const ana = await t.mkUser(ANA, 'Ana', { plan: 'FAMILY', subscriptionStatus: 'ACTIVE', stripeCustomerId: 'cus_A', stripeSubscriptionId: 'sub_A' });
    const bia = await t.mkUser(BIA, 'Bia');
    const caio = await t.mkUser('5567999990003', 'Caio');
    const hh = await t.add('household', { ownerId: ana.id });
    Object.assign(ana, { householdId: hh.id, householdJoinedAt: new Date('2026-10-01') });
    Object.assign(t.rows('user').find((u) => u.id === ana.id)!, { householdId: hh.id, householdJoinedAt: new Date('2026-10-01') });
    Object.assign(t.rows('user').find((u) => u.id === bia.id)!, { householdId: hh.id, householdJoinedAt: new Date('2026-10-02') });
    Object.assign(t.rows('user').find((u) => u.id === caio.id)!, { householdId: hh.id, householdJoinedAt: new Date('2026-10-03') });
    await t.add('householdInvite', { householdId: hh.id, codeHash: 'used', createdById: ana.id, expiresAt: new Date('2026-10-05'), usedAt: new Date('2026-10-02'), usedById: bia.id });
    await t.add('householdInvite', { householdId: hh.id, codeHash: 'open', createdById: ana.id, expiresAt: new Date('2026-12-09') });
    await t.add('goal', { userId: ana.id, category: null, monthlyLimitCents: 300000 }); // meta da família
    await seedData(t, bia, '-bia');

    await t.say(ANA, 'excluir conta');
    expect(t.lastTo(ana)).toContain('os membros perdem o acesso premium');
    await t.say(ANA, 'excluir');
    await t.say(ANA, '4821');

    expect(t.rows('user').map((u) => u.id).sort()).toEqual([bia.id, caio.id].sort());
    const household = t.rows('household')[0]!;
    expect(household).toMatchObject({ ownerId: bia.id, deletedAt: null });
    expect(t.rows('goal').filter((g) => g.userId === bia.id && g.monthlyLimitCents === 300000)).toHaveLength(1);
    expect(t.rows('householdInvite')).toHaveLength(0);
    expect(t.notified.map((n) => n.userId).sort()).toEqual([bia.id, caio.id].sort());
    expect(t.notified.find((n) => n.userId === bia.id)!.text).toContain('Agora *você* administra');
    expect(t.rows('expense').filter((e) => e.userId === bia.id)).toHaveLength(3);
  });

  it('membro da família: sai sem mexer na posse; último membro: família encerrada é apagada', async () => {
    const t = await world();
    const ana = await t.mkUser(ANA, 'Ana');
    const bia = await t.mkUser(BIA, 'Bia');
    const hh = await t.add('household', { ownerId: ana.id });
    for (const u of [ana, bia]) Object.assign(t.rows('user').find((r) => r.id === u.id)!, { householdId: hh.id, householdJoinedAt: new Date(u === ana ? '2026-10-01' : '2026-10-02') });

    await t.say(BIA, 'apagar minha conta');
    expect(t.lastTo(bia)).toContain('Você sairá da família');
    await t.say(BIA, 'excluir');
    await t.say(BIA, '4821');
    expect(t.rows('household')[0]).toMatchObject({ ownerId: ana.id, deletedAt: null });
    expect(t.notified).toEqual([{ userId: ana.id, text: 'Um membro excluiu a conta e saiu da família.' }]);

    await t.say(ANA, 'excluir conta');
    await t.say(ANA, 'excluir');
    await t.say(ANA, '4821');
    expect(t.rows('user')).toHaveLength(0);
    expect(t.rows('household')).toHaveLength(0);
  });

  it('falha no Stripe: nada é apagado e o usuário é avisado', async () => {
    const stripe = stripeMock(subscription({ status: 'active' }));
    stripe.subscriptions.cancel.mockRejectedValueOnce(Object.assign(new Error('boom'), { code: 'api_error' }));
    const t = await world({ stripe });
    const ana = await proUser(t);
    await seedData(t, ana);
    await t.say(ANA, 'excluir conta');
    await t.say(ANA, 'excluir');
    await t.say(ANA, '4821');
    expect(t.lastTo(ana)).toBe(accountMsg.deleteBillingUnavailable);
    expect(t.rows('user')).toHaveLength(1);
    expect(t.rows('expense')).toHaveLength(3);
  });

  it('Stripe não configurado com assinatura viva: recusa; assinatura já encerrada: apaga', async () => {
    const t = await world({ stripe: null });
    const ana = await proUser(t);
    await t.say(ANA, 'excluir conta');
    await t.say(ANA, 'excluir');
    await t.say(ANA, '4821');
    expect(t.lastTo(ana)).toBe(accountMsg.deleteBillingUnavailable);
    expect(t.rows('user')).toHaveLength(1);

    Object.assign(t.rows('user')[0]!, { subscriptionStatus: 'CANCELED', plan: 'FREE' });
    await t.say(ANA, 'excluir conta');
    await t.say(ANA, 'excluir');
    await t.say(ANA, '4821');
    expect(t.rows('user')).toHaveLength(0);
  });

  it('idempotente no Stripe: assinatura já cancelada e Customer inexistente', async () => {
    const stripe = stripeMock(subscription({ status: 'canceled' }));
    stripe.customers.del.mockRejectedValueOnce(Object.assign(new Error('No such customer'), { code: 'resource_missing' }));
    const t = await world({ stripe });
    const ana = await proUser(t);
    await t.say(ANA, 'excluir conta');
    await t.say(ANA, 'excluir');
    await t.say(ANA, '4821');
    expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
    expect(t.rows('user')).toHaveLength(0);
    expect(t.sent.at(-1)!.text).not.toContain('assinatura foi cancelada');
    expect(ana.id).toBeTruthy();
  });

  it('repetir "excluir conta" no meio reenvia a etapa atual', async () => {
    const t = await world();
    const ana = await t.mkUser(ANA, 'Ana');
    await t.say(ANA, 'excluir conta');
    await t.say(ANA, 'excluir');
    await t.say(ANA, 'excluir conta');
    expect(t.lastTo(ana)).toBe(accountMsg.deleteCode('4821'));
    await t.say(ANA, 'excluir 4821');
    expect(t.rows('user')).toHaveLength(0);
  });
});

describe('cobertura do esquema', () => {
  it('toda tabela que referencia User é apagada na exclusão', () => {
    const schema = readFileSync(new URL('../../../../packages/db/prisma/schema.prisma', import.meta.url), 'utf8');
    const source = readFileSync(new URL('./delete.ts', import.meta.url), 'utf8');
    const models = [...schema.matchAll(/model (\w+) \{([\s\S]*?)\n\}/g)]
      .filter(([, name, body]) => name !== 'User' && /\bUser\s+@relation/.test(body!))
      .map(([, name]) => name!.charAt(0).toLowerCase() + name!.slice(1));
    expect(models.length).toBeGreaterThan(5);
    // Apagado, ou anonimizado (userId: null) quando o agregado precisa ficar.
    for (const m of models) expect(source, m).toMatch(new RegExp(`tx\\.${m}\\.(deleteMany|updateMany\\(\\{ where, data: \\{ userId: null \\} \\}\\))`));
  });
});
