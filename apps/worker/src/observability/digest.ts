import type { PrismaClient } from '@assessoria/db';
import { DateTime } from 'luxon';
import { DEFAULT_TZ } from '../dates.js';
import type { Alerter } from './alert.js';
import { usd } from './usage.js';

const tokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1).replace('.', ',')}M` : n >= 1000 ? `${Math.round(n / 1000)}K` : String(n));

function groupSum<T>(rows: T[], key: (r: T) => string, val: (r: T) => number) {
  const m = new Map<string, number>();
  for (const r of rows) m.set(key(r), (m.get(key(r)) ?? 0) + val(r));
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}

/**
 * Digest diário de custo (para o admin, via webhook): custo de IA de ontem (fuso padrão) por recurso,
 * modelo e top usuários (só ids), comparação com anteontem, quem bateu o teto e crons com falha.
 */
export async function runCostDigest(deps: {
  db: Pick<PrismaClient, 'llmUsage' | 'jobRun'>;
  alert: Alerter;
  capMicros: number;
  now?: () => Date;
  zone?: string;
}) {
  const zone = deps.zone ?? DEFAULT_TZ;
  const today = DateTime.fromJSDate(deps.now?.() ?? new Date(), { zone }).startOf('day');
  const start = today.minus({ days: 1 });
  const prevStart = today.minus({ days: 2 });
  const span = (a: DateTime, b: DateTime) => ({ gte: a.toJSDate(), lt: b.toJSDate() });

  const [rows, prev, failed] = await Promise.all([
    deps.db.llmUsage.findMany({
      where: { createdAt: span(start, today) },
      select: { userId: true, feature: true, model: true, costMicros: true, inputTokens: true, outputTokens: true, cacheReadTokens: true, cacheWriteTokens: true },
    }),
    deps.db.llmUsage.findMany({ where: { createdAt: span(prevStart, start) }, select: { costMicros: true } }),
    deps.db.jobRun.findMany({ where: { status: 'FAILED', startedAt: span(start, today) }, select: { job: true } }),
  ]);

  const total = rows.reduce((n, r) => n + r.costMicros, 0);
  const prevTotal = prev.reduce((n, r) => n + r.costMicros, 0);
  const byUser = groupSum(rows.filter((r) => r.userId), (r) => r.userId!, (r) => r.costMicros);
  const overCap = deps.capMicros > 0 ? byUser.filter(([, c]) => c >= deps.capMicros).length : 0;
  const delta = prevTotal > 0 ? Math.round(((total - prevTotal) / prevTotal) * 100) : null;
  const failedJobs = groupSum(failed, (r) => r.job, () => 1);

  const line = (list: [string, number][], fmt: (n: number) => string, max = 5) => list.slice(0, max).map(([k, v]) => `${k} ${fmt(v)}`).join(' · ') || '—';
  const text = [
    `📊 *Custo de IA — ${start.toFormat('dd/MM/yyyy')}*`,
    `Total: *${usd(total)}* em ${rows.length} chamadas` + (delta === null ? '' : ` (${delta >= 0 ? '+' : ''}${delta}% vs. dia anterior: ${usd(prevTotal)})`),
    `Por recurso: ${line(groupSum(rows, (r) => r.feature, (r) => r.costMicros), usd)}`,
    `Por modelo: ${line(groupSum(rows, (r) => r.model, (r) => r.costMicros), usd)}`,
    `Tokens: entrada ${tokens(rows.reduce((n, r) => n + r.inputTokens, 0))} · saída ${tokens(rows.reduce((n, r) => n + r.outputTokens, 0))} · cache lido ${tokens(rows.reduce((n, r) => n + r.cacheReadTokens, 0))} · cache gravado ${tokens(rows.reduce((n, r) => n + r.cacheWriteTokens, 0))}`,
    `Top usuários (id): ${line(byUser, usd)}`,
    `Usuários no teto diário: ${overCap}`,
    `Crons com falha: ${failedJobs.length ? line(failedJobs, (n) => `×${n}`, 10) : 'nenhum'}`,
  ].join('\n');

  await deps.alert.alert(text, { level: 'info', key: `digest:${start.toISODate()}`, ttlSeconds: 26 * 3600 });
  return { totalMicros: total, calls: rows.length, users: byUser.length, overCap, failedJobs: failed.length };
}
