import type { PrismaClient, User } from '@assessoria/db';

export type SummaryCommand = 'stop' | 'start';

const STOP = new Set(['parar resumo', 'desativar resumo', 'cancelar resumo', 'sair do resumo', 'parar resumo semanal']);
const START = new Set(['ativar resumo', 'quero resumo', 'voltar resumo', 'ativar resumo semanal']);

/** Recebe o texto já normalizado (`normalizeCommand`). */
export function parseSummaryCommand(cmd: string): SummaryCommand | null {
  if (STOP.has(cmd)) return 'stop';
  if (START.has(cmd)) return 'start';
  return null;
}

export const summaryCmdMsg = {
  stopped: 'Pronto, não vou mais mandar o resumo semanal. 👍 Para voltar, digite *ativar resumo*.',
  started: '✅ Resumo semanal ativado! Todo domingo, às 19h, mando como foi sua semana. Para parar, digite *parar resumo*.',
};

export async function runSummaryCommand(u: User, cmd: SummaryCommand, db: Pick<PrismaClient, 'user'>, now: Date): Promise<string> {
  const optIn = cmd === 'start';
  await db.user.update({ where: { id: u.id }, data: { weeklySummaryOptIn: optIn, weeklySummaryOptInAt: optIn ? now : null } });
  return optIn ? summaryCmdMsg.started : summaryCmdMsg.stopped;
}
