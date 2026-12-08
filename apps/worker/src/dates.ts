import { DateTime, type Zone } from 'luxon';

export const DEFAULT_TZ = 'America/Campo_Grande';

export function nowIn(tz: string, now: Date = new Date()): DateTime {
  const dt = DateTime.fromJSDate(now, { zone: tz });
  return dt.isValid ? dt : DateTime.fromJSDate(now, { zone: DEFAULT_TZ });
}

/**
 * Converte uma data "YYYY-MM-DD" (no fuso do usuário) no instante do lançamento.
 * Hoje → agora; outro dia → meio-dia local (evita escorregar de dia com fuso).
 */
export function entryInstant(date: string | undefined, now: DateTime): Date {
  if (!date) return now.toJSDate();
  const day = DateTime.fromISO(date, { zone: now.zone });
  if (!day.isValid) throw new Error(`data inválida: ${date}`);
  if (day.hasSame(now, 'day')) return now.toJSDate();
  return day.set({ hour: 12, minute: 0, second: 0, millisecond: 0 }).toJSDate();
}

/** Intervalo [início do dia `from`, fim do dia `to`] no fuso do usuário, em UTC. */
export function dayRange(from: string, to: string, zone: string | Zone): { gte: Date; lte: Date } {
  const start = DateTime.fromISO(from, { zone });
  const end = DateTime.fromISO(to, { zone });
  if (!start.isValid || !end.isValid) throw new Error('datas inválidas');
  if (end < start) throw new Error('a data final é anterior à inicial');
  return { gte: start.startOf('day').toJSDate(), lte: end.endOf('day').toJSDate() };
}

export function formatDay(d: Date, zone: string | Zone): string {
  return DateTime.fromJSDate(d, { zone }).toFormat('dd/MM/yyyy');
}
