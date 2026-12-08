import type { PrismaClient, Recurring, User } from '@assessoria/db';
import { DateTime } from 'luxon';
import { DEFAULT_TZ } from '../dates.js';
import { brl } from '../money.js';
import { isWithinServiceWindow, type Recipient, type SendResult } from '../whatsapp/send.js';
import { checkPriceChange, detectRecurring, type DetectResult, type RecurringDb } from './detect.js';

export const REMINDER_TEMPLATE = 'lembrete_recorrente';
export const PRICE_CHANGE_TEMPLATE = 'aviso_preco';
/** Lembrete só para mensais e anuais (semanais, como feira, viram ruído). */
export const REMIND_MIN_PERIOD = 30;

type Log = { info: (obj: object, msg: string) => void; warn: (obj: object, msg: string) => void };

function zoneOf(u: Pick<User, 'timezone'>): string {
  return DateTime.local().setZone(u.timezone).isValid ? u.timezone : DEFAULT_TZ;
}
const firstName = (u: Pick<User, 'name'>) => u.name?.trim().split(/\s+/)[0] || 'tudo bem';

/** Cron 02:30: roda a detecção para todos os usuários que já aceitaram os termos. */
export async function runRecurringDetection(deps: { db: RecurringDb; now?: () => Date; batchSize?: number; log?: Log }): Promise<DetectResult & { users: number }> {
  const take = deps.batchSize ?? 500;
  const total = { created: 0, updated: 0, stopped: 0, priceChanges: 0, users: 0 };
  let cursor: string | undefined;
  for (;;) {
    const users = await deps.db.user.findMany({
      where: { termsAcceptedAt: { not: null }, ...(cursor ? { id: { gt: cursor } } : {}) },
      select: { id: true },
      orderBy: { id: 'asc' },
      take,
    });
    if (!users.length) break;
    cursor = users.at(-1)!.id;
    for (const u of users) {
      try {
        const r = await detectRecurring(u.id, deps);
        total.created += r.created;
        total.updated += r.updated;
        total.stopped += r.stopped;
        total.priceChanges += r.priceChanges;
        total.users++;
      } catch (err) {
        deps.log?.warn({ userId: u.id, err: (err as Error).message }, 'cron: detecção de recorrentes falhou');
      }
    }
    if (users.length < take) break;
  }
  deps.log?.info(total, 'cron: detecção de recorrentes');
  return total;
}

export function reminderText(u: Pick<User, 'name'>, day: string, items: Pick<Recurring, 'description' | 'lastAmountCents'>[]): string {
  return (
    `🔔 Oi, ${firstName(u)}! Amanhã (${day}) ${items.length === 1 ? 'tem uma cobrança prevista' : 'tem cobranças previstas'}:\n` +
    items.map((r) => `• ${r.description} — ${brl(r.lastAmountCents)}`).join('\n') +
    '\n\nPara parar de avisar sobre algum, diga, por exemplo: _ignorar recorrente Netflix_.'
  );
}

export function reminderList(items: Pick<Recurring, 'description' | 'lastAmountCents'>[]): string {
  return items.map((r) => `${r.description} ${brl(r.lastAmountCents)}`).join(' · ');
}

function changeLabel(previous: number, current: number): string {
  const c = checkPriceChange(previous, current);
  const pct = Math.abs(c?.pct ?? Math.round(((current - previous) / previous) * 100));
  return current > previous ? `aumento de ${pct}%` : `redução de ${pct}%`;
}

export function priceChangeText(u: Pick<User, 'name'>, r: Pick<Recurring, 'description' | 'lastAmountCents' | 'previousAmountCents'>): string {
  const prev = r.previousAmountCents!;
  return (
    `💸 ${firstName(u)}, a cobrança de *${r.description}* mudou: ${brl(prev)} → *${brl(r.lastAmountCents)}* (${changeLabel(prev, r.lastAmountCents)}).\n` +
    'Se não reconhece essa mudança, vale conferir com a empresa.'
  );
}

export interface ReminderDeps {
  db: Pick<PrismaClient, 'user' | 'recurring'>;
  sendText: (u: Recipient, text: string) => Promise<SendResult>;
  sendTemplate: (u: Recipient, name: string, params: string[]) => Promise<SendResult>;
  now?: () => Date;
  log?: Log;
}

/**
 * Cron 09:00: lembra as cobranças previstas para amanhã (um aviso por `nextAt`, idempotente com
 * compare-and-set em `reminderSentFor`) e avisa mudanças de preço acima de 10% (uma vez cada).
 * Dentro da janela de 24h vai texto livre; fora, template aprovado.
 */
export async function runRecurringReminder(deps: ReminderDeps): Promise<{ reminders: number; priceChanges: number; failed: number }> {
  const nowDate = deps.now?.() ?? new Date();
  const out = { reminders: 0, priceChanges: 0, failed: 0 };

  // Candidatos: previstos nas próximas ~60h (o "amanhã" exato é decidido no fuso de cada usuário).
  const [due, changed] = await Promise.all([
    deps.db.recurring.findMany({
      where: { status: 'ACTIVE', periodDays: { gte: REMIND_MIN_PERIOD }, nextAt: { gt: nowDate, lte: new Date(nowDate.getTime() + 60 * 3600_000) } },
    }),
    deps.db.recurring.findMany({ where: { status: 'ACTIVE', priceChangedAt: { not: null }, priceChangeNotifiedAt: null } }),
  ]);
  const userIds = [...new Set([...due, ...changed].map((r) => r.userId))];
  if (!userIds.length) return out;
  const users = await deps.db.user.findMany({ where: { id: { in: userIds }, termsAcceptedAt: { not: null } } });

  for (const u of users) {
    const zone = zoneOf(u);
    const tomorrow = DateTime.fromJSDate(nowDate, { zone }).plus({ days: 1 }).toISODate();

    // Lembretes de amanhã.
    const mine = due.filter(
      (r) => r.userId === u.id && DateTime.fromJSDate(r.nextAt, { zone }).toISODate() === tomorrow && r.reminderSentFor?.getTime() !== r.nextAt.getTime(),
    );
    const claimed: Recurring[] = [];
    for (const r of mine) {
      const { count } = await deps.db.recurring.updateMany({
        where: { id: r.id, nextAt: r.nextAt, reminderSentFor: r.reminderSentFor },
        data: { reminderSentFor: r.nextAt },
      });
      if (count) claimed.push(r);
    }
    if (claimed.length) {
      const day = DateTime.fromJSDate(claimed[0]!.nextAt, { zone }).toFormat('dd/MM');
      const res = isWithinServiceWindow(u.lastInboundAt, nowDate)
        ? await deps.sendText(u, reminderText(u, day, claimed))
        : await deps.sendTemplate(u, REMINDER_TEMPLATE, [firstName(u), day, reminderList(claimed)]);
      if (res.ok) out.reminders += claimed.length;
      else {
        out.failed++;
        for (const r of claimed) {
          await deps.db.recurring.updateMany({ where: { id: r.id, reminderSentFor: r.nextAt }, data: { reminderSentFor: r.reminderSentFor } });
        }
        deps.log?.warn({ userId: u.id, reason: res.reason }, 'cron: lembrete de recorrente não enviado');
      }
    }

    // Mudanças de preço.
    for (const r of changed.filter((c) => c.userId === u.id && c.previousAmountCents !== null)) {
      const { count } = await deps.db.recurring.updateMany({
        where: { id: r.id, priceChangeNotifiedAt: null, priceChangedAt: r.priceChangedAt },
        data: { priceChangeNotifiedAt: nowDate },
      });
      if (!count) continue;
      const prev = r.previousAmountCents!;
      const res = isWithinServiceWindow(u.lastInboundAt, nowDate)
        ? await deps.sendText(u, priceChangeText(u, r))
        : await deps.sendTemplate(u, PRICE_CHANGE_TEMPLATE, [firstName(u), r.description, brl(prev), brl(r.lastAmountCents), changeLabel(prev, r.lastAmountCents)]);
      if (res.ok) out.priceChanges++;
      else {
        out.failed++;
        await deps.db.recurring.updateMany({ where: { id: r.id, priceChangeNotifiedAt: nowDate }, data: { priceChangeNotifiedAt: null } });
        deps.log?.warn({ userId: u.id, reason: res.reason }, 'cron: aviso de preço não enviado');
      }
    }
  }
  deps.log?.info(out, 'cron: lembretes de recorrentes');
  return out;
}
