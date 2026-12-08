import type { PrismaClient } from '@assessoria/db';

export type CheckState = 'ok' | 'down' | 'stale' | 'starting' | 'backlog';

export interface HealthReport {
  status: 'ok' | 'degraded' | 'down';
  checks: { db: CheckState; redis: CheckState; heartbeat: CheckState; queue: CheckState };
  queue?: { waiting: number; failed: number };
  uptimeSeconds: number;
}

export interface HealthDeps {
  db: Pick<PrismaClient, '$queryRaw' | 'jobRun'>;
  redis?: { ping(): Promise<string> };
  queue?: { getJobCounts(...types: string[]): Promise<Record<string, number>> };
  bootAt: Date;
  now?: () => Date;
  /** Heartbeat mais antigo que isto = "stale" (padrão 15 min). */
  heartbeatMaxMinutes?: number;
  queueBacklog?: number;
}

const withTimeout = <T>(p: Promise<T>, ms = 2000) =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), ms).unref())]);

/**
 * /health: banco e Redis fora → "down" (503, o balanceador tira a instância); heartbeat parado ou fila
 * acumulada → "degraded" (200, mas o monitor externo pode alertar). Sem dados de usuário.
 */
export async function checkHealth(deps: HealthDeps): Promise<{ httpStatus: 200 | 503; body: HealthReport }> {
  const now = deps.now?.() ?? new Date();
  const uptimeSeconds = Math.floor((now.getTime() - deps.bootAt.getTime()) / 1000);
  const maxHb = (deps.heartbeatMaxMinutes ?? 15) * 60_000;

  const [db, redis] = await Promise.all([
    withTimeout(deps.db.$queryRaw`SELECT 1`).then(() => 'ok' as const, () => 'down' as const),
    deps.redis ? withTimeout(deps.redis.ping()).then(() => 'ok' as const, () => 'down' as const) : Promise.resolve('ok' as const),
  ]);

  let heartbeat: CheckState = 'down';
  if (db === 'ok') {
    const last = await deps.db.jobRun.findFirst({ where: { job: 'heartbeat', status: 'OK' }, orderBy: { startedAt: 'desc' } }).catch(() => null);
    if (last && now.getTime() - last.startedAt.getTime() <= maxHb) heartbeat = 'ok';
    else heartbeat = now.getTime() - deps.bootAt.getTime() <= maxHb ? 'starting' : 'stale';
  }

  let queue: CheckState = 'ok';
  let counts: { waiting: number; failed: number } | undefined;
  if (deps.queue && redis === 'ok') {
    try {
      const c = await withTimeout(deps.queue.getJobCounts('waiting', 'failed'));
      counts = { waiting: c.waiting ?? 0, failed: c.failed ?? 0 };
      if (counts.waiting > (deps.queueBacklog ?? 500)) queue = 'backlog';
    } catch {
      queue = 'down';
    }
  }

  const down = db === 'down' || redis === 'down';
  const degraded = heartbeat === 'stale' || queue !== 'ok';
  return {
    httpStatus: down ? 503 : 200,
    body: { status: down ? 'down' : degraded ? 'degraded' : 'ok', checks: { db, redis, heartbeat, queue }, ...(counts ? { queue: counts } : {}), uptimeSeconds },
  };
}
