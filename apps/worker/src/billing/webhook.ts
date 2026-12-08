import { Prisma, type PrismaClient, type User } from '@assessoria/db';
import type Stripe from 'stripe';
import { formatDay } from '../dates.js';
import { brl } from '../money.js';
import type { Recipient, SendResult } from '../whatsapp/send.js';
import { PLAN_LABEL } from './access.js';
import { idOf, syncSubscription, type PaidPlan, type StripeLike } from './stripe.js';

export const PAYMENT_FAILED_TEMPLATE = 'pagamento_falhou';

export interface WebhookDeps {
  stripe: StripeLike;
  webhookSecret: string;
  db: Pick<PrismaClient, '$transaction' | 'stripeEvent'>;
  prices: Record<PaidPlan, string>;
  sendText: (u: Recipient, text: string) => Promise<SendResult>;
  sendTemplate: (u: Recipient, name: string, params: string[]) => Promise<SendResult>;
  log?: { info: (obj: object, msg: string) => void; warn: (obj: object, msg: string) => void; error: (obj: object, msg: string) => void };
}

type Tx = Pick<Prisma.TransactionClient, 'user' | 'stripeEvent'>;
type Notification = () => Promise<unknown>;

const SUBSCRIPTION_EVENTS = new Set([
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'customer.subscription.paused',
  'customer.subscription.resumed',
  'customer.subscription.trial_will_end',
]);

function firstName(u: User): string {
  return u.name?.split(' ')[0] || 'tudo bem';
}

/** ID da assinatura referenciada pelo evento, para buscar o estado atual no Stripe. */
function subscriptionIdOf(event: Stripe.Event): string | null {
  const obj = event.data.object as unknown as Record<string, unknown>;
  if (SUBSCRIPTION_EVENTS.has(event.type)) return (obj as { id: string }).id;
  if (event.type === 'checkout.session.completed') {
    const s = obj as unknown as Stripe.Checkout.Session;
    return s.mode === 'subscription' ? idOf(s.subscription) : null;
  }
  if (event.type === 'invoice.payment_failed' || event.type === 'invoice.paid') {
    const inv = obj as unknown as Stripe.Invoice;
    return idOf(inv.parent?.subscription_details?.subscription ?? null);
  }
  return null;
}

async function processEvent(
  event: Stripe.Event,
  sub: Stripe.Subscription | null,
  tx: Tx,
  deps: WebhookDeps,
): Promise<Notification[]> {
  const notify: Notification[] = [];

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object as Stripe.Checkout.Session;
    if (!sub) return notify;
    const user = await syncSubscription(tx.user, sub, deps.prices, session.client_reference_id);
    if (user) {
      const trial = user.subscriptionStatus === 'TRIALING' && user.trialEndsAt;
      const text =
        `🎉 Assinatura *${PLAN_LABEL[user.plan]}* ativada!` +
        (trial ? ` Seu teste grátis vai até ${formatDay(user.trialEndsAt!, user.timezone)}.` : '') +
        '\nAgora você pode mandar áudios e fotos de comprovantes. Digite *ajuda* para ver tudo.';
      // Normalmente dentro da janela de 24h (o usuário pediu o link no chat); fora dela, não envia.
      notify.push(() => deps.sendText(user, text));
    }
    return notify;
  }

  if (SUBSCRIPTION_EVENTS.has(event.type) || event.type === 'invoice.paid') {
    if (sub) await syncSubscription(tx.user, sub, deps.prices);
    return notify;
  }

  if (event.type === 'invoice.payment_failed') {
    const invoice = event.data.object as Stripe.Invoice;
    const user = sub
      ? await syncSubscription(tx.user, sub, deps.prices)
      : await tx.user.findUnique({ where: { stripeCustomerId: idOf(invoice.customer) ?? '' } });
    if (user) {
      // Template: funciona fora da janela de 24h. Parâmetros: {{1}} nome, {{2}} valor.
      notify.push(() => deps.sendTemplate(user, PAYMENT_FAILED_TEMPLATE, [firstName(user), brl(invoice.amount_due)]));
    }
    return notify;
  }

  return notify; // demais eventos: só registrados
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

/**
 * Processa um webhook do Stripe. Idempotente por `event.id`: o evento é registrado na mesma
 * transação das alterações; reenvio ou concorrência devolvem 200 sem reprocessar.
 * Notificações ao usuário só saem depois do commit.
 */
export async function handleStripeWebhook(
  raw: Buffer,
  signature: string | undefined,
  deps: WebhookDeps,
): Promise<{ status: number }> {
  let event: Stripe.Event;
  try {
    event = deps.stripe.webhooks.constructEvent(raw, signature ?? '', deps.webhookSecret);
  } catch {
    deps.log?.warn({}, 'stripe: assinatura do webhook inválida');
    return { status: 400 };
  }

  let notifications: Notification[] = [];
  try {
    // Atalho para reenvios: evita chamar a API do Stripe à toa. A garantia real é a transação abaixo.
    if (await deps.db.stripeEvent.findUnique({ where: { id: event.id } })) return { status: 200 };

    // Busca o estado atual fora da transação (chamada de rede).
    const subId = subscriptionIdOf(event);
    const sub = subId ? await deps.stripe.subscriptions.retrieve(subId) : null;

    const outcome = await deps.db.$transaction(async (tx) => {
      if (await tx.stripeEvent.findUnique({ where: { id: event.id } })) return 'duplicate' as const;
      notifications = await processEvent(event, sub, tx, deps);
      await tx.stripeEvent.create({ data: { id: event.id, type: event.type } });
      return 'processed' as const;
    });
    deps.log?.info({ eventId: event.id, type: event.type, outcome }, 'stripe: webhook');
    if (outcome === 'duplicate') return { status: 200 };
  } catch (err) {
    if (isUniqueViolation(err)) return { status: 200 }; // outro worker processou o mesmo evento
    deps.log?.error({ eventId: event.id, type: event.type, err: (err as Error).message }, 'stripe: falha ao processar');
    return { status: 500 }; // Stripe tenta de novo
  }

  for (const send of notifications) {
    try {
      const res = (await send()) as SendResult;
      if (!res.ok) deps.log?.warn({ eventId: event.id, reason: res.reason }, 'stripe: notificação não enviada');
    } catch (err) {
      deps.log?.warn({ eventId: event.id, err: (err as Error).message }, 'stripe: notificação falhou');
    }
  }
  return { status: 200 };
}
