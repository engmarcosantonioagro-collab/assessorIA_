import type { User } from '@assessoria/db';
import { beforeEach, describe, expect, it } from 'vitest';
import { createFakeDb } from '../test/fake-db.js';
import { asStripe, PRICES, stripeMock } from '../test/stripe.js';
import { billingMsg, parseBillingCommand, runBillingCommand } from './commands.js';
import type { BillingDeps } from './stripe.js';

const now = new Date('2026-12-07T12:00:00Z');
let fake: ReturnType<typeof createFakeDb>;
let stripe: ReturnType<typeof stripeMock>;
let user: User;

function deps(): BillingDeps {
  return { stripe: asStripe(stripe), db: fake.db, config: { prices: PRICES, appUrl: 'https://app.example.com', trialDays: 14 } };
}

beforeEach(async () => {
  fake = createFakeDb();
  stripe = stripeMock();
  user = (await fake.raw.user.create({ data: { id: 'u1', phoneHash: 'h', name: 'Maria' } as never })) as User;
});

describe('parseBillingCommand', () => {
  it.each([
    ['assinar', { kind: 'subscribe' }],
    ['planos', { kind: 'subscribe' }],
    ['assinar pro', { kind: 'subscribe', plan: 'PRO' }],
    ['assinar familia', { kind: 'subscribe', plan: 'FAMILY' }],
    ['assinatura', { kind: 'portal' }],
    ['cancelar assinatura', { kind: 'portal' }],
    ['mercado 50', null],
  ])('"%s"', (cmd, expected) => expect(parseBillingCommand(cmd)).toEqual(expected));
});

describe('runBillingCommand', () => {
  it('assinar: cria customer sem PII, checkout com trial de 14 dias e manda os dois links', async () => {
    const reply = await runBillingCommand(user, { kind: 'subscribe' }, deps(), now);
    expect(stripe.customers.create).toHaveBeenCalledTimes(1);
    expect(stripe.customers.create.mock.calls[0]![0]).toEqual({ metadata: { userId: 'u1' }, preferred_locales: ['pt-BR'] });
    expect(fake.userRows()[0]!.stripeCustomerId).toBe('cus_new');

    const calls = stripe.checkout.sessions.create.mock.calls.map((c) => c[0]);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      mode: 'subscription',
      customer: 'cus_new',
      client_reference_id: 'u1',
      line_items: [{ price: PRICES.PRO, quantity: 1 }],
      subscription_data: { trial_period_days: 14, metadata: { userId: 'u1', plan: 'PRO' } },
      locale: 'pt-BR',
    });
    expect(calls[1]!.line_items![0]!.price).toBe(PRICES.FAMILY);
    expect(reply).toContain('14 dias grátis');
    expect(reply).toContain(`https://checkout.stripe.com/c/pay/${PRICES.PRO}`);
    expect(reply).toContain(`https://checkout.stripe.com/c/pay/${PRICES.FAMILY}`);
  });

  it('quem já usou o trial não ganha outro', async () => {
    const reply = await runBillingCommand({ ...user, trialEndsAt: new Date('2026-10-01'), stripeCustomerId: 'cus_1' }, { kind: 'subscribe', plan: 'PRO' }, deps(), now);
    const params = stripe.checkout.sessions.create.mock.calls[0]![0];
    expect(params.subscription_data).not.toHaveProperty('trial_period_days');
    expect(stripe.customers.create).not.toHaveBeenCalled();
    expect(reply).not.toContain('grátis');
  });

  it('assinante ativo não recebe link de checkout', async () => {
    const pro = { ...user, plan: 'PRO', subscriptionStatus: 'TRIALING', trialEndsAt: new Date('2026-12-21T12:00:00Z') } as User;
    const reply = await runBillingCommand(pro, { kind: 'subscribe' }, deps(), now);
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
    expect(reply).toContain('plano *Pro*');
    expect(reply).toContain('21/12/2026');
  });

  it('portal: link para quem tem customer, convite para quem não tem', async () => {
    expect(await runBillingCommand(user, { kind: 'portal' }, deps(), now)).toBe(billingMsg.noSubscription);
    const reply = await runBillingCommand({ ...user, stripeCustomerId: 'cus_1' }, { kind: 'portal' }, deps(), now);
    expect(stripe.billingPortal.sessions.create).toHaveBeenCalledWith({ customer: 'cus_1', return_url: 'https://app.example.com/assinatura', locale: 'pt-BR' });
    expect(reply).toContain('https://billing.stripe.com/p/session/x');
  });

  it('sem Stripe configurado ou com erro: mensagens amigáveis', async () => {
    expect(await runBillingCommand(user, { kind: 'subscribe' }, undefined, now)).toBe(billingMsg.unavailable);
    stripe.checkout.sessions.create.mockRejectedValueOnce(new Error('stripe fora'));
    expect(await runBillingCommand(user, { kind: 'subscribe' }, deps(), now)).toBe(billingMsg.error);
  });
});
