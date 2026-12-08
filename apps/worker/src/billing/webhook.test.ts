import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeDb } from '../test/fake-db.js';
import { asStripe, PRICES, signedEvent, stripeMock, subscription, WEBHOOK_SECRET } from '../test/stripe.js';
import { handleStripeWebhook, PAYMENT_FAILED_TEMPLATE, type WebhookDeps } from './webhook.js';

let fake: ReturnType<typeof createFakeDb>;
let sendText: ReturnType<typeof vi.fn>;
let sendTemplate: ReturnType<typeof vi.fn>;

async function seedUser(over: Record<string, unknown> = {}) {
  return fake.raw.user.create({ data: { id: 'u1', phoneEnc: 'x', phoneHash: 'h1', name: 'Maria Silva', lastInboundAt: new Date(), ...over } as never });
}
const user = () => fake.userRows().find((u) => u.id === 'u1')!;

function deps(stripe = stripeMock()): WebhookDeps {
  return {
    stripe: asStripe(stripe),
    webhookSecret: WEBHOOK_SECRET,
    db: fake.db,
    prices: PRICES,
    sendText: sendText as never,
    sendTemplate: sendTemplate as never,
  };
}

beforeEach(async () => {
  fake = createFakeDb();
  sendText = vi.fn(async () => ({ ok: true, messageId: 'm' }));
  sendTemplate = vi.fn(async () => ({ ok: true, messageId: 'm' }));
  await seedUser();
});

describe('assinatura do webhook', () => {
  it('assinatura válida é processada', async () => {
    const { raw, signature } = signedEvent('customer.subscription.updated', subscription());
    expect(await handleStripeWebhook(raw, signature, deps())).toEqual({ status: 200 });
    expect(fake.events()).toHaveLength(1);
  });

  it('assinatura inválida → 400, nada processado', async () => {
    const { raw } = signedEvent('customer.subscription.updated', subscription());
    const stripe = stripeMock();
    expect(await handleStripeWebhook(raw, 't=1,v1=deadbeef', deps(stripe))).toEqual({ status: 400 });
    expect(await handleStripeWebhook(raw, undefined, deps(stripe))).toEqual({ status: 400 });
    expect(stripe.subscriptions.retrieve).not.toHaveBeenCalled();
    expect(fake.events()).toHaveLength(0);
  });

  it('corpo alterado → 400', async () => {
    const { raw, signature } = signedEvent('customer.subscription.updated', subscription());
    const tampered = Buffer.from(raw.toString().replace('sub_1', 'sub_2'));
    expect((await handleStripeWebhook(tampered, signature, deps())).status).toBe(400);
  });
});

describe('idempotência', () => {
  it('mesmo event.id duas vezes processa uma vez só', async () => {
    const ev = signedEvent('checkout.session.completed', { id: 'cs_1', mode: 'subscription', subscription: 'sub_1', client_reference_id: 'u1' });
    const stripe = stripeMock();
    expect((await handleStripeWebhook(ev.raw, ev.signature, deps(stripe))).status).toBe(200);
    expect((await handleStripeWebhook(ev.raw, ev.signature, deps(stripe))).status).toBe(200);
    expect(fake.events()).toHaveLength(1);
    expect(stripe.subscriptions.retrieve).toHaveBeenCalledTimes(1);
    expect(sendText).toHaveBeenCalledTimes(1);
  });

  it('falha no processamento → 500, sem registrar o evento (Stripe reenvia) e sem notificar', async () => {
    const ev = signedEvent('checkout.session.completed', { id: 'cs_1', mode: 'subscription', subscription: 'sub_1', client_reference_id: 'u1' });
    const update = fake.raw.user.update;
    fake.raw.user.update = async () => {
      throw new Error('db fora');
    };
    expect((await handleStripeWebhook(ev.raw, ev.signature, deps())).status).toBe(500);
    expect(fake.events()).toHaveLength(0);
    expect(sendText).not.toHaveBeenCalled();

    fake.raw.user.update = update;
    expect((await handleStripeWebhook(ev.raw, ev.signature, deps())).status).toBe(200);
    expect(user().plan).toBe('PRO');
  });
});

describe('sincronização', () => {
  it('checkout concluído liga o usuário ao Stripe, inicia o trial e avisa no chat', async () => {
    const ev = signedEvent('checkout.session.completed', { id: 'cs_1', mode: 'subscription', subscription: 'sub_1', client_reference_id: 'u1' });
    await handleStripeWebhook(ev.raw, ev.signature, deps());
    expect(user()).toMatchObject({
      plan: 'PRO',
      subscriptionStatus: 'TRIALING',
      stripeCustomerId: 'cus_1',
      stripeSubscriptionId: 'sub_1',
      trialEndsAt: new Date('2026-12-21T12:00:00Z'),
      currentPeriodEnd: new Date('2026-12-21T12:00:00Z'),
    });
    expect(sendText.mock.calls[0]![1]).toContain('Assinatura *Pro* ativada');
    expect(sendText.mock.calls[0]![1]).toContain('21/12/2026');
  });

  it('usa o estado atual buscado no Stripe, não o snapshot do evento', async () => {
    const stripe = stripeMock(subscription({ status: 'active' }));
    const ev = signedEvent('customer.subscription.updated', subscription({ status: 'trialing' }));
    await handleStripeWebhook(ev.raw, ev.signature, deps(stripe));
    expect(user().subscriptionStatus).toBe('ACTIVE');
  });

  it('plano Família pelo price', async () => {
    const stripe = stripeMock(subscription({ status: 'active', metadata: {} }, { price: { id: PRICES.FAMILY } }));
    const ev = signedEvent('customer.subscription.updated', subscription());
    await fake.raw.user.update({ where: { id: 'u1' }, data: { stripeCustomerId: 'cus_1' } });
    await handleStripeWebhook(ev.raw, ev.signature, deps(stripe));
    expect(user().plan).toBe('FAMILY');
  });

  it('assinatura cancelada volta ao gratuito', async () => {
    await fake.raw.user.update({ where: { id: 'u1' }, data: { plan: 'PRO', subscriptionStatus: 'ACTIVE', stripeSubscriptionId: 'sub_1', stripeCustomerId: 'cus_1' } });
    const stripe = stripeMock(subscription({ status: 'canceled' }));
    const ev = signedEvent('customer.subscription.deleted', subscription({ status: 'canceled' }));
    await handleStripeWebhook(ev.raw, ev.signature, deps(stripe));
    expect(user()).toMatchObject({ plan: 'FREE', subscriptionStatus: 'CANCELED' });
  });

  it('cancelamento de uma assinatura antiga não derruba a atual', async () => {
    await fake.raw.user.update({ where: { id: 'u1' }, data: { plan: 'PRO', subscriptionStatus: 'ACTIVE', stripeSubscriptionId: 'sub_new', stripeCustomerId: 'cus_1' } });
    const stripe = stripeMock(subscription({ id: 'sub_old', status: 'canceled' }));
    const ev = signedEvent('customer.subscription.deleted', subscription({ id: 'sub_old', status: 'canceled' }));
    await handleStripeWebhook(ev.raw, ev.signature, deps(stripe));
    expect(user()).toMatchObject({ plan: 'PRO', subscriptionStatus: 'ACTIVE', stripeSubscriptionId: 'sub_new' });
  });
});

describe('pagamento falhou', () => {
  it('envia o template pagamento_falhou com nome e valor', async () => {
    await fake.raw.user.update({ where: { id: 'u1' }, data: { stripeCustomerId: 'cus_1', stripeSubscriptionId: 'sub_1' } });
    const stripe = stripeMock(subscription({ status: 'past_due' }));
    const invoice = { id: 'in_1', customer: 'cus_1', amount_due: 2990, parent: { subscription_details: { subscription: 'sub_1' } } };
    const ev = signedEvent('invoice.payment_failed', invoice);
    expect((await handleStripeWebhook(ev.raw, ev.signature, deps(stripe))).status).toBe(200);
    expect(sendTemplate).toHaveBeenCalledWith(expect.objectContaining({ id: 'u1' }), PAYMENT_FAILED_TEMPLATE, ['Maria', 'R$ 29,90']);
    expect(user().subscriptionStatus).toBe('PAST_DUE');
  });

  it('falha no envio do template não muda a resposta 200', async () => {
    await fake.raw.user.update({ where: { id: 'u1' }, data: { stripeCustomerId: 'cus_1' } });
    sendTemplate.mockRejectedValueOnce(new Error('meta fora'));
    const invoice = { id: 'in_1', customer: 'cus_1', amount_due: 2990, parent: null };
    const ev = signedEvent('invoice.payment_failed', invoice);
    expect((await handleStripeWebhook(ev.raw, ev.signature, deps())).status).toBe(200);
    expect(fake.events()).toHaveLength(1);
  });
});

it('eventos não tratados são só registrados', async () => {
  const ev = signedEvent('customer.updated', { id: 'cus_1' });
  const stripe = stripeMock();
  expect((await handleStripeWebhook(ev.raw, ev.signature, deps(stripe))).status).toBe(200);
  expect(stripe.subscriptions.retrieve).not.toHaveBeenCalled();
  expect(fake.events().map((e) => e.type)).toEqual(['customer.updated']);
});
