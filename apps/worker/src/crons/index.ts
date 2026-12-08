import cron from 'node-cron';
import { DEFAULT_TZ } from '../dates.js';
import { runTrialReminders, type TrialReminderDeps } from './trial-reminder.js';
import { runWeeklySummary, type WeeklySummaryDeps } from './weekly-summary.js';
import { runRecurringDetection, runRecurringReminder, type ReminderDeps } from '../recurring/reminder.js';
import type { RecurringDb } from '../recurring/detect.js';
import { runMonthlyReport, type MonthlyReportDeps } from './monthly-report.js';
import { monitored, type MonitorDeps } from '../observability/monitor.js';
import { runDeadmanCheck, runHeartbeat } from '../observability/deadman.js';
import { runCostDigest } from '../observability/digest.js';
import { runRetention } from '../observability/retention.js';

type Params<F extends (...a: never[]) => unknown> = Parameters<F>[0];

export interface CronDeps {
  trialReminders: TrialReminderDeps;
  weeklySummary: WeeklySummaryDeps;
  recurringDetection: { db: RecurringDb; log?: ReminderDeps['log'] };
  recurringReminder: ReminderDeps;
  monthlyReport: MonthlyReportDeps;
  heartbeat: Params<typeof runHeartbeat>;
  deadman: Params<typeof runDeadmanCheck>;
  costDigest: Params<typeof runCostDigest>;
  retention: Params<typeof runRetention>;
  /** JobRun + Sentry + alerta de admin em toda execução. */
  monitor: MonitorDeps;
}

interface Job {
  name: string;
  expression: string;
  timezone: string;
  run: () => Promise<unknown>;
}

/** Os crons. Cada um só chama a função `runX()` correspondente (testável em separado). */
export function cronJobs(deps: CronDeps): Job[] {
  return [
    // De hora em hora, às 10 min, entre 9h e 20h (não acordar ninguém).
    { name: 'trial-reminder', expression: '10 9-20 * * *', timezone: DEFAULT_TZ, run: () => runTrialReminders(deps.trialReminders) },
    // De hora em hora aos domingos e segundas (UTC): cobre domingo 19h–23h em qualquer fuso.
    { name: 'weekly-summary', expression: '20 * * * 0,1', timezone: 'UTC', run: () => runWeeklySummary(deps.weeklySummary) },
    // Detecção de recorrentes de madrugada (não envia mensagens; mudanças de preço ficam para as 09:00).
    { name: 'recurring-detection', expression: '30 2 * * *', timezone: DEFAULT_TZ, run: () => runRecurringDetection(deps.recurringDetection) },
    { name: 'recurring-reminder', expression: '0 9 * * *', timezone: DEFAULT_TZ, run: () => runRecurringReminder(deps.recurringReminder) },
    // Relatório mensal: de hora em hora nos dias 1 e 2 (UTC); runMonthlyReport decide pelo fuso de cada usuário.
    { name: 'monthly-report', expression: '40 * 1,2 * *', timezone: 'UTC', run: () => runMonthlyReport(deps.monthlyReport) },
    // Observabilidade.
    { name: 'heartbeat', expression: '*/5 * * * *', timezone: 'UTC', run: () => runHeartbeat(deps.heartbeat) },
    { name: 'deadman', expression: '7,22,37,52 * * * *', timezone: 'UTC', run: () => runDeadmanCheck(deps.deadman) },
    { name: 'cost-digest', expression: '30 8 * * *', timezone: DEFAULT_TZ, run: () => runCostDigest(deps.costDigest) },
    { name: 'retention', expression: '15 3 * * *', timezone: DEFAULT_TZ, run: () => runRetention(deps.retention) },
  ];
}

/** Agenda todos os crons, cada um envolvido em monitored() (sem sobreposição). */
export function startCrons(deps: CronDeps) {
  const tasks = cronJobs(deps).map((job) =>
    cron.schedule(job.expression, monitored(job.name, job.run, deps.monitor), { timezone: job.timezone, name: job.name, noOverlap: true }),
  );
  return { stop: () => Promise.all(tasks.map((t) => t.stop())) };
}
