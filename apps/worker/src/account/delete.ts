import type { PrismaClient, User } from '@assessoria/db';
import type { StripeLike } from '../billing/stripe.js';
import { createHouseholdService, type HouseholdService } from '../family/household.js';

export type DeleteDb = Pick<
  PrismaClient,
  'user' | 'expense' | 'income' | 'goal' | 'recurring' | 'monthlyReport' | 'llmUsage' | 'categoryCache' | 'webSession' | 'webLoginToken' | 'household' | 'householdInvite' | '$transaction'
>;
type Tx = Omit<DeleteDb, '$transaction'>;

export interface DeleteDeps {
  db: DeleteDb;
  /** Ausente = Stripe não configurado (conta com assinatura viva não é apagada). */
  stripe?: Pick<StripeLike, 'subscriptions' | 'customers'>;
  household?: HouseholdService;
  /** Aviso aos membros que ficam na família (best-effort). */
  notifyMember?: (userId: string, text: string) => Promise<void>;
  /** Dados fora do banco (Redis: histórico da conversa, comprovante pendente...). */
  purgeCache?: (userId: string) => Promise<void>;
  now?: () => Date;
  log?: { info: (obj: object, msg: string) => void; warn: (obj: object, msg: string) => void };
}

export class AccountDeletionError extends Error {
  constructor(readonly code: 'billing_unavailable' | 'stripe_error' | 'not_found') {
    super(code);
  }
}

export interface DeleteResult {
  subscriptionCanceled: boolean;
  family: { newOwnerId: string | null; dissolved: boolean; remainingIds: string[] } | null;
}

const ENDED = new Set(['canceled', 'incomplete_expired']);
const isMissing = (err: unknown) => (err as { code?: string })?.code === 'resource_missing';

/** Cancela a assinatura na hora (sem cobranças futuras) e apaga o Customer no Stripe. Idempotente. */
async function cancelStripe(u: User, deps: DeleteDeps): Promise<boolean> {
  if (!u.stripeSubscriptionId && !u.stripeCustomerId) return false;
  if (!deps.stripe) {
    const alive = u.stripeSubscriptionId && !['NONE', 'CANCELED', 'INCOMPLETE_EXPIRED'].includes(u.subscriptionStatus);
    if (alive) throw new AccountDeletionError('billing_unavailable');
    return false;
  }
  let canceled = false;
  try {
    if (u.stripeSubscriptionId) {
      try {
        const sub = await deps.stripe.subscriptions.retrieve(u.stripeSubscriptionId);
        if (!ENDED.has(sub.status)) {
          await deps.stripe.subscriptions.cancel(u.stripeSubscriptionId, { invoice_now: false, prorate: false }, { idempotencyKey: `delete-account:${u.id}` });
          canceled = true;
        }
      } catch (err) {
        if (!isMissing(err)) throw err;
      }
    }
    if (u.stripeCustomerId) {
      try {
        await deps.stripe.customers.del(u.stripeCustomerId);
      } catch (err) {
        if (!isMissing(err)) throw err;
      }
    }
  } catch (err) {
    deps.log?.warn({ userId: u.id, err: (err as Error).message }, 'conta: falha ao cancelar no Stripe');
    throw new AccountDeletionError('stripe_error');
  }
  return canceled;
}

/**
 * Exclui a conta de vez (LGPD). Ordem:
 * 1. Stripe: cancela a assinatura e apaga o Customer — se falhar, nada é apagado (não deixar cobrança viva);
 * 2. família: sai como num "sair da família" (posse e metas da família passam ao membro mais antigo);
 * 3. banco: apaga em cascata, numa transação, tudo que referencia o usuário (exclusão física, não lógica).
 * Repetir é seguro: cada etapa ignora o que já foi feito.
 */
export async function deleteAccount(userId: string, deps: DeleteDeps): Promise<DeleteResult> {
  const now = deps.now ?? (() => new Date());
  const u = (await deps.db.user.findUnique({ where: { id: userId } })) as User | null;
  if (!u) throw new AccountDeletionError('not_found');

  const subscriptionCanceled = await cancelStripe(u, deps);

  let family: DeleteResult['family'] = null;
  if (u.householdId) {
    const household = deps.household ?? createHouseholdService(deps.db, { now });
    family = await household.leave(u);
    for (const id of family.remainingIds) {
      const text =
        id === family.newOwnerId
          ? 'Um membro excluiu a conta e saiu da família. Agora *você* administra a família: convites e metas ficam com você.'
          : 'Um membro excluiu a conta e saiu da família.';
      await deps.notifyMember?.(id, text).catch(() => undefined);
    }
  }

  await deps.db.$transaction(async (tx: Tx) => {
    const where = { userId };
    await tx.webSession.deleteMany({ where });
    await tx.webLoginToken.deleteMany({ where });
    await tx.categoryCache.deleteMany({ where });
    await tx.recurring.deleteMany({ where });
    await tx.monthlyReport.deleteMany({ where });
    // Uso de IA: mantém o custo agregado, sem vínculo com a pessoa.
    await tx.llmUsage.updateMany({ where, data: { userId: null } });
    await tx.goal.deleteMany({ where });
    await tx.expense.deleteMany({ where });
    await tx.income.deleteMany({ where });
    // Convites criados por ele e famílias já encerradas que ele criou.
    const owned = await tx.household.findMany({ where: { ownerId: userId, deletedAt: { not: null } }, select: { id: true } });
    const ownedIds = owned.map((h) => h.id);
    await tx.householdInvite.deleteMany({ where: { OR: [{ createdById: userId }, { householdId: { in: ownedIds } }] } });
    await tx.household.deleteMany({ where: { id: { in: ownedIds } } });
    await tx.householdInvite.updateMany({ where: { usedById: userId }, data: { usedById: null } });
    await tx.user.delete({ where: { id: userId } });
  });

  await deps.purgeCache?.(userId).catch((err: Error) => deps.log?.warn({ userId, err: err.message }, 'conta: falha ao limpar cache'));
  deps.log?.info({ userId, subscriptionCanceled, family: !!family }, 'conta: excluída');
  return { subscriptionCanceled, family };
}
