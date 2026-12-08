import type { PrismaClient } from '@assessoria/db';

export const RETENTION_DAYS = 90;

/**
 * Retenção: apaga registros operacionais com mais de 90 dias — uso de IA, execuções de cron, eventos do
 * Stripe já processados (o Stripe só reenvia por ~3 dias) e tokens/sessões do painel vencidos há 90 dias.
 * Dados financeiros do usuário não entram aqui (só saem com "excluir conta").
 */
export async function runRetention(deps: {
  db: Pick<PrismaClient, 'llmUsage' | 'jobRun' | 'stripeEvent' | 'webLoginToken' | 'webSession'>;
  now?: () => Date;
  days?: number;
}) {
  const cutoff = new Date((deps.now?.() ?? new Date()).getTime() - (deps.days ?? RETENTION_DAYS) * 86_400_000);
  const [llmUsage, jobRuns, stripeEvents, loginTokens, sessions] = await Promise.all([
    deps.db.llmUsage.deleteMany({ where: { createdAt: { lt: cutoff } } }),
    deps.db.jobRun.deleteMany({ where: { startedAt: { lt: cutoff } } }),
    deps.db.stripeEvent.deleteMany({ where: { processedAt: { lt: cutoff } } }),
    deps.db.webLoginToken.deleteMany({ where: { expiresAt: { lt: cutoff } } }),
    deps.db.webSession.deleteMany({ where: { OR: [{ expiresAt: { lt: cutoff } }, { revokedAt: { lt: cutoff } }] } }),
  ]);
  return { llmUsage: llmUsage.count, jobRuns: jobRuns.count, stripeEvents: stripeEvents.count, loginTokens: loginTokens.count, sessions: sessions.count };
}
