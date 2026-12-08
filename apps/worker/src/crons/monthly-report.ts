import { Prisma, type MonthlyReport, type PrismaClient, type User } from '@assessoria/db';
import { DateTime } from 'luxon';
import { hasAccess } from '../billing/access.js';
import { DEFAULT_TZ } from '../dates.js';
import { reportMonthFor, sendReport, type ReportDeps } from '../report/send.js';

/** Envio no dia 1, a partir das 08:00 no fuso do usuário. */
export const SEND_DAY = 1;
export const SEND_HOUR = 8;
export const MAX_ATTEMPTS = 3;
/** "SENDING" mais antigo que isto é tratado como falha (processo caiu no meio). */
const STALE_MS = 30 * 60_000;

export interface MonthlyReportDeps extends Omit<ReportDeps, 'db'> {
  db: ReportDeps['db'] & Pick<PrismaClient, 'monthlyReport'>;
  batchSize?: number;
  log?: { info: (obj: object, msg: string) => void; warn: (obj: object, msg: string) => void };
}

export function isSendTime(u: Pick<User, 'timezone'>, nowDate: Date): boolean {
  const zone = DateTime.local().setZone(u.timezone).isValid ? u.timezone : DEFAULT_TZ;
  const local = DateTime.fromJSDate(nowDate, { zone });
  return local.day === SEND_DAY && local.hour >= SEND_HOUR;
}

const isUnique = (err: unknown) => err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

/**
 * Reserva o envio do mês (idempotência pela linha única userId+month em MonthlyReport).
 * Falha anterior (ou envio travado) pode ser retomada até MAX_ATTEMPTS, com compare-and-set.
 */
async function claim(db: MonthlyReportDeps['db'], userId: string, month: string, nowDate: Date): Promise<MonthlyReport | null> {
  try {
    return await db.monthlyReport.create({ data: { userId, month, status: 'SENDING', attempts: 1, createdAt: nowDate, updatedAt: nowDate } });
  } catch (err) {
    if (!isUnique(err)) throw err;
  }
  const row = await db.monthlyReport.findUnique({ where: { userId_month: { userId, month } } });
  if (!row || row.attempts >= MAX_ATTEMPTS) return null;
  const stale = row.status === 'SENDING' && nowDate.getTime() - row.updatedAt.getTime() > STALE_MS;
  if (row.status !== 'FAILED' && !stale) return null;
  const { count } = await db.monthlyReport.updateMany({
    where: { id: row.id, status: row.status, attempts: row.attempts },
    data: { status: 'SENDING', attempts: row.attempts + 1, updatedAt: nowDate },
  });
  return count ? { ...row, status: 'SENDING', attempts: row.attempts + 1 } : null;
}

/**
 * Relatório mensal automático: no dia 1 a partir das 08:00 (fuso de cada usuário) envia o PDF do mês
 * anterior a quem tem acesso premium (próprio ou da família) e não desligou (config_relatorio).
 * Idempotente: um envio por usuário e mês; mês sem lançamentos não envia nada.
 */
export async function runMonthlyReport(deps: MonthlyReportDeps): Promise<{ sent: number; empty: number; failed: number; skipped: number }> {
  const nowDate = deps.now?.() ?? new Date();
  const take = deps.batchSize ?? 200;
  const out = { sent: 0, empty: 0, failed: 0, skipped: 0 };
  let cursor: string | undefined;
  for (;;) {
    const users = (await deps.db.user.findMany({
      where: { termsAcceptedAt: { not: null }, monthlyReportEnabled: true, ...(cursor ? { id: { gt: cursor } } : {}) },
      orderBy: { id: 'asc' },
      take,
    })) as User[];
    if (!users.length) break;
    cursor = users.at(-1)!.id;

    for (const u of users) {
      if (!isSendTime(u, nowDate)) continue;
      const premium = deps.scope ? await deps.scope.hasAccessFamily(u, nowDate) : hasAccess(u, nowDate);
      if (!premium) {
        out.skipped++;
        continue;
      }
      const month = reportMonthFor(u, nowDate);
      const row = await claim(deps.db, u.id, month, nowDate);
      if (!row) continue;
      try {
        const res = await sendReport(u, month, { ...deps, now: () => nowDate });
        if (res.ok || res.reason === 'empty') {
          await deps.db.monthlyReport.update({
            where: { id: row.id },
            data: { status: 'SENT', sentAt: res.ok ? nowDate : null, error: res.ok ? null : 'empty' },
          });
          if (res.ok) out.sent++;
          else out.empty++;
        } else {
          await deps.db.monthlyReport.update({ where: { id: row.id }, data: { status: 'FAILED', error: res.reason } });
          out.failed++;
          deps.log?.warn({ userId: u.id, month, reason: res.reason }, 'cron: relatório mensal não enviado');
        }
      } catch (err) {
        await deps.db.monthlyReport.update({ where: { id: row.id }, data: { status: 'FAILED', error: 'exception' } });
        out.failed++;
        deps.log?.warn({ userId: u.id, month, err: (err as Error).message }, 'cron: relatório mensal falhou');
      }
    }
    if (users.length < take) break;
  }
  deps.log?.info(out, 'cron: relatório mensal');
  return out;
}
