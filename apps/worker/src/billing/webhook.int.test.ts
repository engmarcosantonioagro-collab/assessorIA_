import { describe, expect, it, vi } from 'vitest';
import { createUser, prisma } from '../test/integration/db.js';
import { asStripe, PRICES, signedEvent, stripeMock, WEBHOOK_SECRET } from '../test/stripe.js';
import { handleStripeWebhook, type WebhookDeps } from './webhook.js';


describe('webhook do Stripe no Postgres real', () => {
  it('o mesmo evento entregue em paralelo a vários workers é processado e notificado uma vez', async () => {
    const u = await createUser(prisma, { lastInboundAt: new Date() });
    const sendText = vi.fn(async () => ({ ok: true as const, messageId: 'm' }));
    const deps: WebhookDeps = {
      stripe: asStripe(stripeMock()),
      webhookSecret: WEBHOOK_SECRET,
      db: prisma,
      prices: PRICES,
      sendText,
      sendTemplate: vi.fn(async () => ({ ok: true as const, messageId: 'm' })),
    };
    const ev = signedEvent('checkout.session.completed', { id: 'cs_1', mode: 'subscription', subscription: 'sub_1', client_reference_id: u.id });

    const results = await Promise.all(Array.from({ length: 5 }, () => handleStripeWebhook(ev.raw, ev.signature, deps)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(await prisma.stripeEvent.count()).toBe(1);
    expect(sendText).toHaveBeenCalledTimes(1);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: u.id } })).plan).toBe('PRO');
  });
});
