import type { Plan, PrismaClient, SubscriptionStatus, User } from '@assessoria/db';
import type Stripe from 'stripe';
import { isTrialEligible } from './access.js';

/** Subconjunto do SDK do Stripe que usamos (facilita mocks). */
export interface StripeLike {
  customers: Pick<Stripe['customers'], 'create' | 'del'>;
  checkout: { sessions: Pick<Stripe['checkout']['sessions'], 'create'> };
  billingPortal: { sessions: Pick<Stripe['billingPortal']['sessions'], 'create'> };
  subscriptions: Pick<Stripe['subscriptions'], 'retrieve' | 'cancel'>;
  webhooks: Pick<Stripe['webhooks'], 'constructEvent'>;
}

export type PaidPlan = Exclude<Plan, 'FREE'>;

export interface BillingConfig {
  prices: Record<PaidPlan, string>;
  /** Base para success/cancel/return URLs (painel web). */
  appUrl: string;
  trialDays: number;
}

export interface BillingDeps {
  stripe: StripeLike;
  db: Pick<PrismaClient, 'user'>;
  config: BillingConfig;
}

const STATUS: Record<string, SubscriptionStatus> = {
  trialing: 'TRIALING',
  active: 'ACTIVE',
  past_due: 'PAST_DUE',
  unpaid: 'UNPAID',
  canceled: 'CANCELED',
  incomplete: 'INCOMPLETE',
  incomplete_expired: 'INCOMPLETE_EXPIRED',
  paused: 'PAUSED',
};
const ENDED = new Set<SubscriptionStatus>(['CANCELED', 'INCOMPLETE_EXPIRED']);

export function mapStatus(status: string): SubscriptionStatus {
  return STATUS[status] ?? 'NONE';
}

export function idOf(ref: string | { id: string } | null | undefined): string | null {
  if (!ref) return null;
  return typeof ref === 'string' ? ref : ref.id;
}

const toDate = (unix: number | null | undefined) => (unix ? new Date(unix * 1000) : null);

/** Garante um Customer no Stripe para o usuário (sem PII: só o id interno em metadata). */
export async function ensureCustomer(u: User, deps: BillingDeps): Promise<string> {
  if (u.stripeCustomerId) return u.stripeCustomerId;
  const customer = await deps.stripe.customers.create(
    { metadata: { userId: u.id }, preferred_locales: ['pt-BR'] },
    { idempotencyKey: `customer:${u.id}` },
  );
  const { count } = await deps.db.user.updateMany({
    where: { id: u.id, stripeCustomerId: null },
    data: { stripeCustomerId: customer.id },
  });
  if (count === 0) {
    // Outro job criou antes: usa o que ficou gravado.
    const fresh = await deps.db.user.findUnique({ where: { id: u.id }, select: { stripeCustomerId: true } });
    if (fresh?.stripeCustomerId) return fresh.stripeCustomerId;
  }
  return customer.id;
}

/** Cria uma sessão de Checkout (assinatura) e devolve a URL para mandar no chat. */
export async function createCheckoutUrl(u: User, plan: PaidPlan, deps: BillingDeps): Promise<string> {
  const customer = await ensureCustomer(u, deps);
  const trial = isTrialEligible(u);
  const session = await deps.stripe.checkout.sessions.create({
    mode: 'subscription',
    customer,
    client_reference_id: u.id,
    line_items: [{ price: deps.config.prices[plan], quantity: 1 }],
    subscription_data: {
      metadata: { userId: u.id, plan },
      ...(trial ? { trial_period_days: deps.config.trialDays } : {}),
    },
    metadata: { userId: u.id, plan },
    locale: 'pt-BR',
    allow_promotion_codes: true,
    success_url: `${deps.config.appUrl}/assinatura/sucesso`,
    cancel_url: `${deps.config.appUrl}/assinatura/cancelada`,
  });
  if (!session.url) throw new Error('checkout sem URL');
  return session.url;
}

/** Link do portal do cliente (trocar cartão, plano, cancelar). */
export async function createPortalUrl(u: User, deps: BillingDeps): Promise<string | null> {
  if (!u.stripeCustomerId) return null;
  const session = await deps.stripe.billingPortal.sessions.create({
    customer: u.stripeCustomerId,
    return_url: `${deps.config.appUrl}/assinatura`,
    locale: 'pt-BR',
  });
  return session.url;
}

export function planFromSubscription(sub: Stripe.Subscription, prices: Record<PaidPlan, string>): PaidPlan | null {
  const priceId = sub.items.data[0]?.price.id;
  if (priceId === prices.FAMILY) return 'FAMILY';
  if (priceId === prices.PRO) return 'PRO';
  const meta = sub.metadata?.plan;
  return meta === 'PRO' || meta === 'FAMILY' ? meta : null;
}

type UserDb = Pick<PrismaClient['user'], 'findUnique' | 'update'>;

/**
 * Espelha o estado da assinatura no User. Recebe a assinatura já buscada no Stripe
 * (estado atual, não o snapshot do evento), então eventos fora de ordem não regridem o estado.
 */
export async function syncSubscription(
  users: UserDb,
  sub: Stripe.Subscription,
  prices: Record<PaidPlan, string>,
  hintUserId?: string | null,
): Promise<User | null> {
  const customerId = idOf(sub.customer);
  const userId = hintUserId ?? sub.metadata?.userId ?? null;
  const user =
    (userId ? await users.findUnique({ where: { id: userId } }) : null) ??
    (customerId ? await users.findUnique({ where: { stripeCustomerId: customerId } }) : null);
  if (!user) return null;

  const status = mapStatus(sub.status);
  // Evento de uma assinatura antiga já encerrada não pode derrubar a atual.
  if (user.stripeSubscriptionId && user.stripeSubscriptionId !== sub.id && ENDED.has(status)) return user;

  const trialEndsAt = toDate(sub.trial_end);
  const item = sub.items.data[0];
  const currentPeriodEnd = toDate(item?.current_period_end);
  const plan = ENDED.has(status) ? 'FREE' : (planFromSubscription(sub, prices) ?? user.plan);

  return users.update({
    where: { id: user.id },
    data: {
      plan,
      subscriptionStatus: status,
      stripeCustomerId: customerId ?? user.stripeCustomerId,
      stripeSubscriptionId: sub.id,
      trialEndsAt: trialEndsAt ?? user.trialEndsAt,
      currentPeriodEnd,
      cancelAtPeriodEnd: sub.cancel_at_period_end,
      // Trial com nova data → o aviso de fim de trial pode sair de novo.
      ...(trialEndsAt && trialEndsAt.getTime() !== user.trialEndsAt?.getTime() ? { trialReminderSentAt: null } : {}),
    },
  });
}
