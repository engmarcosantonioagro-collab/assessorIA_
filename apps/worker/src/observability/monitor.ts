import type { Prisma, PrismaClient } from '@assessoria/db';
import type { Alerter } from './alert.js';
import { captureError, scrubString, scrubValue } from './sentry.js';

export interface MonitorDeps {
  db: Pick<PrismaClient, 'jobRun'>;
  alert?: Alerter;
  now?: () => Date;
  log?: { info: (obj: object, msg: string) => void; warn: (obj: object, msg: string) => void };
  /** Padrão: captureError (Sentry). Injetável nos testes. */
  capture?: (err: unknown, ctx: { tags: Record<string, string> }) => void;
}

/** Só contagens/strings curtas do resultado vão para o banco (passadas pelo scrub). */
function summarize(result: unknown): Prisma.InputJsonValue | undefined {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return undefined;
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(result as Record<string, unknown>)) {
    if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    else if (typeof v === 'string') out[k] = scrubString(v).slice(0, 100);
    else if (Array.isArray(v)) out[k] = v.length;
  }
  return scrubValue(out) as Prisma.InputJsonValue;
}

/**
 * Envolve um cron: registra JobRun (RUNNING → OK/FAILED, duração, resumo), manda falhas ao Sentry e
 * ao webhook de admin (um alerta por job por hora). Nunca lança: o node-cron só agenda.
 */
export function monitored<T>(job: string, fn: () => Promise<T>, deps: MonitorDeps): () => Promise<T | undefined> {
  const now = () => deps.now?.() ?? new Date();
  return async () => {
    const startedAt = now();
    let runId: string | null = null;
    try {
      runId = (await deps.db.jobRun.create({ data: { job, status: 'RUNNING', startedAt } })).id;
    } catch (err) {
      deps.log?.warn({ job, err: (err as Error).message }, 'monitor: falha ao registrar início');
    }
    const finish = async (data: Prisma.JobRunUpdateInput) => {
      if (!runId) return;
      try {
        const finishedAt = now();
        await deps.db.jobRun.update({ where: { id: runId }, data: { ...data, finishedAt, durationMs: finishedAt.getTime() - startedAt.getTime() } });
      } catch (err) {
        deps.log?.warn({ job, err: (err as Error).message }, 'monitor: falha ao registrar fim');
      }
    };
    try {
      const result = await fn();
      await finish({ status: 'OK', result: summarize(result) });
      return result;
    } catch (err) {
      const message = scrubString((err as Error)?.message ?? String(err)).slice(0, 500);
      await finish({ status: 'FAILED', error: message });
      (deps.capture ?? captureError)(err, { tags: { job } });
      deps.log?.warn({ job, err: message }, 'monitor: job falhou');
      await deps.alert?.alert(`Cron *${job}* falhou: ${message}`, { level: 'error', key: `job:${job}`, ttlSeconds: 3600 });
      return undefined;
    }
  };
}
