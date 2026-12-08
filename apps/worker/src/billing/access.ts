import type { Plan, SubscriptionStatus, User } from '@assessoria/db';

type AccessFields = Pick<User, 'plan' | 'subscriptionStatus' | 'trialEndsAt' | 'currentPeriodEnd'>;

/** Status com acesso. PAST_DUE mantém acesso enquanto o Stripe tenta cobrar de novo. */
const STATUS_WITH_ACCESS = new Set<SubscriptionStatus>(['TRIALING', 'ACTIVE', 'PAST_DUE']);

/** Folga após o fim do período, caso um webhook do Stripe atrase ou se perca. */
export const ACCESS_GRACE_MS = 3 * 24 * 60 * 60 * 1000;

/** O usuário pode usar as features premium? */
export function hasAccess(u: AccessFields, now: Date = new Date()): boolean {
  if (u.plan === 'FREE') return false;
  if (!STATUS_WITH_ACCESS.has(u.subscriptionStatus)) return false;
  const end = u.subscriptionStatus === 'TRIALING' ? u.trialEndsAt : u.currentPeriodEnd;
  if (end && now.getTime() > end.getTime() + ACCESS_GRACE_MS) return false;
  return true;
}

/** Elegível a teste grátis: nunca teve trial. */
export function isTrialEligible(u: Pick<User, 'trialEndsAt'>): boolean {
  return u.trialEndsAt === null;
}

export const PLAN_LABEL: Record<Plan, string> = { FREE: 'Gratuito', PRO: 'Pro', FAMILY: 'Família' };

/** Tipos de mensagem premium (no gratuito, só texto). */
export const PREMIUM_MESSAGE_TYPES = new Set(['audio', 'image', 'document']);

export function premiumBlockedMessage(type: string, trialEligible: boolean): string {
  const what =
    type === 'audio' ? 'Entender áudios' : type === 'image' ? 'Ler fotos de comprovantes' : 'Importar extratos';
  return (
    `${what} é um recurso do plano *Pro*. ✨\n` +
    (trialEligible ? 'Teste grátis por 14 dias: digite *assinar*.' : 'Para assinar, digite *assinar*.') +
    '\n\nNo plano gratuito você pode registrar por texto, ex.: _mercado 52,30_.'
  );
}
