import Stripe from 'stripe';
import { vi } from 'vitest';
import type { StripeLike } from '../billing/stripe.js';

export const WEBHOOK_SECRET = 'whsec_test_secret';
export const PRICES = { PRO: 'price_pro', FAMILY: 'price_family' };
/** SDK real só para assinar/verificar webhooks (sem rede). */
export const realStripe = new Stripe('sk_test_dummy');

let seq = 0;

export function subscription(over: Partial<Record<string, unknown>> = {}, item: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'sub_1',
    object: 'subscription',
    customer: 'cus_1',
    status: 'trialing',
    trial_end: Math.floor(new Date('2026-12-21T12:00:00Z').getTime() / 1000),
    cancel_at_period_end: false,
    metadata: { userId: 'u1', plan: 'PRO' },
    items: {
      data: [
        {
          price: { id: PRICES.PRO },
          current_period_end: Math.floor(new Date('2026-12-21T12:00:00Z').getTime() / 1000),
          ...item,
        },
      ],
    },
    ...over,
  } as unknown as Stripe.Subscription;
}

/** Monta um evento e o header Stripe-Signature válido. */
export function signedEvent(type: string, object: unknown, id = `evt_${++seq}`) {
  const payload = JSON.stringify({ id, object: 'event', type, created: 1_765_000_000, data: { object } });
  const signature = realStripe.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET });
  return { raw: Buffer.from(payload), signature, id };
}

export function stripeMock(sub: Stripe.Subscription | (() => Stripe.Subscription) = subscription()) {
  return {
    customers: {
      create: vi.fn(async (_params: unknown, _opts?: unknown) => ({ id: 'cus_new' }) as Stripe.Customer),
      del: vi.fn(async (id: string) => ({ id, object: 'customer', deleted: true }) as Stripe.DeletedCustomer),
    },
    checkout: {
      sessions: {
        create: vi.fn(async (params: Stripe.Checkout.SessionCreateParams) => ({ url: `https://checkout.stripe.com/c/pay/${params.line_items![0]!.price}` }) as Stripe.Checkout.Session),
      },
    },
    billingPortal: {
      sessions: { create: vi.fn(async () => ({ url: 'https://billing.stripe.com/p/session/x' }) as Stripe.BillingPortal.Session) },
    },
    subscriptions: {
      retrieve: vi.fn(async (_id: string) => (typeof sub === 'function' ? sub() : sub)),
      cancel: vi.fn(async (_id: string, _params?: unknown, _opts?: unknown) => ({ ...(typeof sub === 'function' ? sub() : sub), status: 'canceled' }) as Stripe.Subscription),
    },
    webhooks: realStripe.webhooks as StripeLike['webhooks'],
  };
}

/** O mock com o tipo que o código espera (os testes mantêm acesso a `.mock`). */
export const asStripe = (m: ReturnType<typeof stripeMock>) => m as unknown as StripeLike;
