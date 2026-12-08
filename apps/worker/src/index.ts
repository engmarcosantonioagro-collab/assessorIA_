import Anthropic from '@anthropic-ai/sdk';
import { prisma } from '@assessoria/db';
import { Worker } from 'bullmq';
import Stripe from 'stripe';
import type { BillingDeps } from './billing/stripe.js';
import { handleStripeWebhook } from './billing/webhook.js';
import { startCrons } from './crons/index.js';
import { getEnv } from './env.js';
import { createRedisHistory } from './history.js';
import { createCategorizer, createImporter } from './import/index.js';
import { createHandlers } from './inbound/handlers.js';
import { createLoginLink } from './web/auth.js';
import { createRedisAccountStore, purgeUserCache } from './account/store.js';
import { familyScope } from './family/scope.js';
import { createHouseholdService } from './family/household.js';
import { processInbound } from './inbound/process.js';
import { createOpenAICompatibleTranscriber } from './media/transcribe.js';
import { createOrchestrator } from './orchestrator.js';
import { createReceiptExtractor } from './receipts/extract.js';
import { createRedisPendingStore } from './receipts/pending.js';
import { createFinanceRegistry } from './tools/finance.js';
import { createInboundQueue, createRedis, INBOUND_QUEUE, makeEnqueueInbound } from './queue.js';
import { buildServer } from './server.js';
import type { InboundJob } from './whatsapp/payload.js';
import { sendDocument, sendDocumentTemplate, sendTemplate, sendText } from './whatsapp/send.js';
import { sendReport, type ReportDeps } from './report/send.js';
import { captureError, flushSentry, initSentry } from './observability/sentry.js';
import { createAlerter, createRedisDedupe } from './observability/alert.js';
import { createUsageTracker, overDailyCap, parsePrices, usd } from './observability/usage.js';
import { checkHealth } from './observability/health.js';
import { DateTime } from 'luxon';
import { DEFAULT_TZ } from './dates.js';

const env = getEnv();
const bootAt = new Date();
initSentry({ dsn: env.SENTRY_DSN, environment: env.SENTRY_ENVIRONMENT ?? env.NODE_ENV });
const redis = createRedis(env.REDIS_URL);
const queue = createInboundQueue(redis);
const alerter = createAlerter({
  webhookUrl: env.ADMIN_ALERT_WEBHOOK_URL,
  environment: env.SENTRY_ENVIRONMENT ?? env.NODE_ENV,
  dedupe: createRedisDedupe(redis),
});
const capMicros = Math.round(env.LLM_DAILY_CAP_USD * 1_000_000);

const stripe =
  env.STRIPE_SECRET_KEY && env.STRIPE_PRICE_PRO && env.STRIPE_PRICE_FAMILY ? new Stripe(env.STRIPE_SECRET_KEY) : undefined;
const prices = { PRO: env.STRIPE_PRICE_PRO ?? '', FAMILY: env.STRIPE_PRICE_FAMILY ?? '' };
const billing: BillingDeps | undefined = stripe
  ? { stripe, db: prisma, config: { prices, appUrl: env.APP_URL, trialDays: env.STRIPE_TRIAL_DAYS } }
  : undefined;

const app = await buildServer({
  appSecret: env.WHATSAPP_APP_SECRET,
  verifyToken: env.WHATSAPP_VERIFY_TOKEN,
  enqueueInbound: makeEnqueueInbound(queue),
  rateLimit: { max: env.WEBHOOK_RATE_LIMIT_MAX, timeWindow: env.WEBHOOK_RATE_LIMIT_WINDOW },
  redis,
  logger: true,
  trustProxy: env.TRUST_PROXY,
  globalRateLimit: { max: env.HTTP_RATE_LIMIT_MAX, timeWindow: '1 minute' },
  hsts: env.NODE_ENV === 'production',
  web: { db: prisma, appUrl: env.APP_URL },
  health: () => checkHealth({ db: prisma, redis, queue, bootAt }),
  onError: (err) => captureError(err, { tags: { area: 'http' } }),
  stripeWebhook:
    stripe && env.STRIPE_WEBHOOK_SECRET
      ? (raw, sig) =>
          handleStripeWebhook(raw, sig, {
            stripe,
            webhookSecret: env.STRIPE_WEBHOOK_SECRET!,
            db: prisma,
            prices,
            sendText: (u, t) => sendText(u, t),
            sendTemplate: (u, n, p) => sendTemplate(u, n, p),
            log: app.log,
          })
      : undefined,
});
if (!billing) app.log.warn('Stripe não configurado: assinaturas indisponíveis');

const anthropic = new Anthropic(); // ANTHROPIC_API_KEY do ambiente
const usage = createUsageTracker({ db: prisma, prices: parsePrices(env.LLM_PRICES), log: app.log });
const history = createRedisHistory(redis);
const family = familyScope(prisma);
const reportDeps: ReportDeps = {
  db: prisma,
  scope: family,
  sendDocument: (u, doc) => sendDocument(u, doc),
  sendDocumentTemplate: (u, name, params, doc) => sendDocumentTemplate(u, name, params, doc),
};
const orchestrator = createOrchestrator({
  client: anthropic,
  db: prisma,
  family,
  report: { send: (u, month) => sendReport(u, month, reportDeps) },
  usage,
  history,
  tools: createFinanceRegistry(),
  model: env.ANTHROPIC_MODEL,
  effort: env.ANTHROPIC_EFFORT,
  log: app.log,
});
const handlers = createHandlers({
  orchestrator,
  sendText: (u, t) => sendText(u, t),
  db: prisma,
  history,
  pending: createRedisPendingStore(redis),
  receipts: createReceiptExtractor({ client: anthropic, model: env.ANTHROPIC_MODEL, usage }),
  importer: createImporter({
    db: prisma,
    categorizer: createCategorizer({ client: anthropic, model: env.ANTHROPIC_MODEL, usage }),
    log: app.log,
  }),
  transcriber:
    env.TRANSCRIPTION_API_URL && env.TRANSCRIPTION_API_KEY
      ? createOpenAICompatibleTranscriber({
          url: env.TRANSCRIPTION_API_URL,
          apiKey: env.TRANSCRIPTION_API_KEY,
          model: env.TRANSCRIPTION_MODEL,
        })
      : undefined,
  limits: {
    audioMaxBytes: env.MEDIA_AUDIO_MAX_BYTES,
    audioMaxSeconds: env.MEDIA_AUDIO_MAX_SECONDS,
    imageMaxBytes: env.MEDIA_IMAGE_MAX_BYTES,
    documentMaxBytes: env.MEDIA_DOCUMENT_MAX_BYTES,
  },
  log: app.log,
});
if (!env.TRANSCRIPTION_API_URL) app.log.warn('TRANSCRIPTION_API_URL não definida: áudios receberão mensagem de indisponível');

const householdService = createHouseholdService(prisma);
const notifyMember = async (userId: string, text: string) => {
  // Avisos a outros membros: melhor esforço (fora da janela de 24h, sendText devolve outside_window).
  const member = await prisma.user.findUnique({ where: { id: userId } });
  if (member) await sendText(member, text);
};
const account = {
  db: prisma,
  store: createRedisAccountStore(redis),
  sendDocument: (u: Parameters<typeof sendDocument>[0], doc: Parameters<typeof sendDocument>[1]) => sendDocument(u, doc),
  stripe,
  household: householdService,
  notifyMember,
  purgeCache: (userId: string) => purgeUserCache(redis, userId),
  log: app.log,
};

const worker = new Worker<InboundJob>(
  INBOUND_QUEUE,
  (job) =>
    processInbound(job.data, {
      db: prisma,
      sendText: (u, t) => sendText(u, t),
      handlers,
      billing,
      terms: { version: env.TERMS_VERSION, termsUrl: env.TERMS_URL, privacyUrl: env.PRIVACY_URL },
      family: {
        household: householdService,
        scope: family,
        notify: notifyMember,
      },
      account,
      web: { createLoginLink: (u) => createLoginLink(prisma, u.id, env.APP_URL, new Date()) },
      log: app.log,
    }),
  { connection: createRedis(env.REDIS_URL), concurrency: 10 },
);
worker.on('failed', (job, err) => {
  // Sem dados do job no log nem no Sentry: contêm telefone e conteúdo da mensagem.
  app.log.error({ jobId: job?.id, attempts: job?.attemptsMade, err: err.message }, 'inbound: job falhou');
  const final = !job || job.attemptsMade >= (job.opts.attempts ?? 1);
  if (final) {
    captureError(err, { tags: { area: 'inbound' } });
    void alerter.alert(`Mensagem descartada após ${job?.attemptsMade ?? '?'} tentativas: ${err.message}`, { level: 'error', key: 'inbound-failed', ttlSeconds: 900 });
  }
});

const crons = startCrons({
  trialReminders: {
    db: prisma,
    sendText: (u, t) => sendText(u, t),
    sendTemplate: (u, n, p) => sendTemplate(u, n, p),
    log: app.log,
  },
  recurringDetection: { db: prisma, log: app.log },
  recurringReminder: {
    db: prisma,
    sendText: (u, t) => sendText(u, t),
    sendTemplate: (u, n, p) => sendTemplate(u, n, p),
    log: app.log,
  },
  monthlyReport: { ...reportDeps, db: prisma, log: app.log },
  heartbeat: { pingUrl: env.DEADMAN_PING_URL },
  deadman: { db: prisma, alert: alerter, bootAt },
  costDigest: { db: prisma, alert: alerter, capMicros },
  retention: { db: prisma, days: env.RETENTION_DAYS },
  monitor: { db: prisma, alert: alerter, log: app.log },
  weeklySummary: {
    db: prisma,
    sendText: (u, t) => sendText(u, t),
    sendTemplate: (u, n, p) => sendTemplate(u, n, p),
    log: app.log,
  },
});

await app.listen({ port: env.WORKER_PORT, host: env.WORKER_HOST });

process.on('unhandledRejection', (err) => {
  app.log.error({ err: (err as Error)?.message }, 'unhandledRejection');
  captureError(err, { tags: { area: 'process' } });
});

async function shutdown() {
  await crons.stop();
  await app.close();
  await worker.close();
  await queue.close();
  await prisma.$disconnect();
  redis.disconnect();
  await flushSentry();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
