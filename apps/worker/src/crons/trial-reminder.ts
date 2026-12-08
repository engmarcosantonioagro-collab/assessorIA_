import type { PrismaClient, User } from '@assessoria/db';
import { PLAN_LABEL } from '../billing/access.js';
import { formatDay } from '../dates.js';
import { isWithinServiceWindow, type Recipient, type SendResult } from '../whatsapp/send.js';

export const TRIAL_REMINDER_TEMPLATE = 'aviso_fim_trial';
export const TRIAL_REMINDER_LEAD_MS = 3 * 24 * 60 * 60 * 1000;

export interface TrialReminderDeps {
  db: Pick<PrismaClient, 'user'>;
  sendText: (u: Recipient, text: string) => Promise<SendResult>;
  sendTemplate: (u: Recipient, name: string, params: string[]) => Promise<SendResult>;
  now?: () => Date;
  batchSize?: number;
  log?: { info: (obj: object, msg: string) => void; warn: (obj: object, msg: string) => void };
}

export function trialReminderText(u: User): string {
  const date = formatDay(u.trialEndsAt!, u.timezone);
  return u.cancelAtPeriodEnd
    ? `⏳ Seu teste grátis do plano *${PLAN_LABEL[u.plan]}* termina em ${date}. Como a assinatura está cancelada, depois disso você volta ao plano gratuito. Para continuar, digite *assinatura*.`
    : `⏳ Seu teste grátis do plano *${PLAN_LABEL[u.plan]}* termina em ${date}. Depois disso, a assinatura será cobrada no cartão cadastrado. Para trocar o cartão ou cancelar, digite *assinatura*.`;
}

/**
 * Avisa quem está em trial e termina nos próximos 3 dias. Idempotente: marca
 * `trialReminderSentAt` antes de enviar (com reversão se o envio falhar).
 */
export async function runTrialReminders(deps: TrialReminderDeps): Promise<{ sent: number; failed: number }> {
  const now = deps.now?.() ?? new Date();
  const users = await deps.db.user.findMany({
    where: {
      subscriptionStatus: 'TRIALING',
      trialReminderSentAt: null,
      trialEndsAt: { gt: now, lte: new Date(now.getTime() + TRIAL_REMINDER_LEAD_MS) },
    },
    take: deps.batchSize ?? 500,
  });

  let sent = 0;
  let failed = 0;
  for (const u of users) {
    const { count } = await deps.db.user.updateMany({
      where: { id: u.id, trialReminderSentAt: null },
      data: { trialReminderSentAt: now },
    });
    if (count === 0) continue; // outra instância já pegou

    // Dentro da janela de 24h, texto livre; fora dela, só template aprovado.
    // Template: {{1}} nome, {{2}} plano, {{3}} data de fim do trial.
    const res = isWithinServiceWindow(u.lastInboundAt, now)
      ? await deps.sendText(u, trialReminderText(u))
      : await deps.sendTemplate(u, TRIAL_REMINDER_TEMPLATE, [
          u.name?.split(' ')[0] || 'tudo bem',
          PLAN_LABEL[u.plan],
          formatDay(u.trialEndsAt!, u.timezone),
        ]);

    if (res.ok) {
      sent++;
    } else {
      failed++;
      await deps.db.user.updateMany({ where: { id: u.id, trialReminderSentAt: now }, data: { trialReminderSentAt: null } });
      deps.log?.warn({ userId: u.id, reason: res.reason }, 'cron: aviso de fim de trial não enviado');
    }
  }
  deps.log?.info({ candidates: users.length, sent, failed }, 'cron: avisos de fim de trial');
  return { sent, failed };
}
