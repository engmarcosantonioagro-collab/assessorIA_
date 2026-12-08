import type { PrismaClient } from '@assessoria/db';
import type { Alerter } from './alert.js';

/** Intervalo máximo (minutos) entre execuções OK de cada cron antes de alertar. */
export const EXPECTED_JOBS: Record<string, number> = {
  heartbeat: 15,
  'trial-reminder': 14 * 60, // de hora em hora, 9h–20h: maior intervalo ~13h
  'recurring-detection': 26 * 60,
  'recurring-reminder': 26 * 60,
  'cost-digest': 26 * 60,
  retention: 26 * 60,
  'weekly-summary': 8 * 24 * 60, // domingos e segundas (UTC)
  'monthly-report': 32 * 24 * 60, // dias 1 e 2
};

/**
 * Heartbeat: a cada 5 min avisa o dead-man switch externo (ex.: Healthchecks/Better Stack, que alerta se o
 * ping parar — cobre o worker inteiro fora do ar). Também vira um JobRun "heartbeat" (usado pelo /health).
 */
export async function runHeartbeat(deps: { pingUrl?: string; fetch?: typeof fetch }): Promise<{ pinged: boolean }> {
  if (!deps.pingUrl) return { pinged: false };
  const res = await (deps.fetch ?? fetch)(deps.pingUrl, { method: 'GET', signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`dead-man switch respondeu ${res.status}`);
  return { pinged: true };
}

/**
 * Dead-man interno: alerta quando um cron não tem execução OK dentro do intervalo esperado (parou de rodar
 * ou falha sempre). Logo após o deploy, conta a partir do boot para não alertar à toa.
 */
export async function runDeadmanCheck(deps: {
  db: Pick<PrismaClient, 'jobRun'>;
  alert?: Alerter;
  bootAt: Date;
  now?: () => Date;
  expected?: Record<string, number>;
}): Promise<{ stale: string[] }> {
  const now = deps.now?.() ?? new Date();
  const stale: string[] = [];
  for (const [job, maxMinutes] of Object.entries(deps.expected ?? EXPECTED_JOBS)) {
    const last = await deps.db.jobRun.findFirst({ where: { job, status: 'OK' }, orderBy: { startedAt: 'desc' } });
    const ref = Math.max(last?.startedAt.getTime() ?? 0, deps.bootAt.getTime());
    const minutes = Math.floor((now.getTime() - ref) / 60_000);
    if (minutes > maxMinutes) {
      stale.push(job);
      const since = last ? `há ${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}` : 'nunca (desde o boot)';
      await deps.alert?.alert(`Dead-man: cron *${job}* sem execução OK ${since} (esperado a cada ${maxMinutes} min no máximo).`, {
        level: 'error',
        key: `deadman:${job}`,
        ttlSeconds: 6 * 3600,
      });
    }
  }
  return { stale };
}
