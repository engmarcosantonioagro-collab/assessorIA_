import type { User } from '@assessoria/db';
import { formatDay } from '../dates.js';
import { hasAccess, isTrialEligible, PLAN_LABEL } from './access.js';
import { createCheckoutUrl, createPortalUrl, ensureCustomer, type BillingDeps, type PaidPlan } from './stripe.js';

export type BillingCommand = { kind: 'subscribe'; plan?: PaidPlan } | { kind: 'portal' };

const SUBSCRIBE = new Set(['assinar', 'planos', 'plano', 'quero assinar', 'teste gratis', 'testar gratis', 'pro', 'upgrade']);
const PORTAL = new Set([
  'assinatura',
  'minha assinatura',
  'portal',
  'gerenciar assinatura',
  'cancelar assinatura',
  'cancelar plano',
  'pagamento',
  'atualizar pagamento',
  'trocar cartao',
]);

/** Reconhece comandos de assinatura (texto já normalizado). */
export function parseBillingCommand(cmd: string): BillingCommand | null {
  if (cmd === 'assinar pro' || cmd === 'plano pro') return { kind: 'subscribe', plan: 'PRO' };
  if (cmd === 'assinar familia' || cmd === 'plano familia') return { kind: 'subscribe', plan: 'FAMILY' };
  if (SUBSCRIBE.has(cmd)) return { kind: 'subscribe' };
  if (PORTAL.has(cmd)) return { kind: 'portal' };
  return null;
}

export const billingMsg = {
  unavailable: 'As assinaturas estão indisponíveis no momento. Tente mais tarde, por favor. 🙏',
  error: 'Não consegui gerar o link agora. Tente de novo em instantes. 🙏',
  noSubscription: 'Você ainda não tem assinatura. Digite *assinar* para ver os planos.',
  portal: (url: string) =>
    `Aqui você troca o cartão, muda de plano ou cancela:\n👉 ${url}\n\nO link vale por pouco tempo; se expirar, digite *assinatura* de novo.`,
  alreadySubscribed: (u: User) =>
    `Você já está no plano *${PLAN_LABEL[u.plan]}*` +
    (u.subscriptionStatus === 'TRIALING' && u.trialEndsAt
      ? ` (teste grátis até ${formatDay(u.trialEndsAt, u.timezone)})`
      : '') +
    '. ✅\nPara gerenciar ou cancelar, digite *assinatura*.',
  plans: (links: Partial<Record<PaidPlan, string>>, trial: boolean) =>
    [
      trial ? '✨ *Planos* — 14 dias grátis' : '✨ *Planos*',
      links.PRO && `*Pro* — áudios, fotos de comprovantes, extratos, resumos e relatório mensal.\n👉 ${links.PRO}`,
      links.FAMILY && `*Família* — tudo do Pro, compartilhado com a sua família.\n👉 ${links.FAMILY}`,
      trial
        ? 'Você só é cobrado depois do teste e pode cancelar quando quiser digitando *assinatura*.'
        : 'Pode cancelar quando quiser digitando *assinatura*.',
    ]
      .filter(Boolean)
      .join('\n\n'),
};

export async function runBillingCommand(
  u: User,
  command: BillingCommand,
  deps: BillingDeps | undefined,
  now: Date = new Date(),
): Promise<string> {
  if (!deps) return billingMsg.unavailable;
  try {
    if (command.kind === 'portal') {
      const url = await createPortalUrl(u, deps);
      return url ? billingMsg.portal(url) : billingMsg.noSubscription;
    }
    if (hasAccess(u, now)) return billingMsg.alreadySubscribed(u);
    const plans: PaidPlan[] = command.plan ? [command.plan] : ['PRO', 'FAMILY'];
    // Um único Customer para os dois links.
    const withCustomer = { ...u, stripeCustomerId: await ensureCustomer(u, deps) };
    const links: Partial<Record<PaidPlan, string>> = {};
    for (const plan of plans) links[plan] = await createCheckoutUrl(withCustomer, plan, deps);
    return billingMsg.plans(links, isTrialEligible(u));
  } catch {
    return billingMsg.error;
  }
}
