import { z } from 'zod';

/** Variável presente mas vazia no .env (ex.: `TRANSCRIPTION_API_URL=`) conta como ausente. */
const emptyAsUndefined = <T extends z.ZodType>(schema: T) => z.preprocess((v) => (v === '' ? undefined : v), schema);

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  WORKER_PORT: z.coerce.number().int().positive().default(3001),
  /** Endereço de escuta. "::" aceita IPv4 e IPv6 (necessário na rede privada do Fly). */
  WORKER_HOST: z.string().min(1).default('0.0.0.0'),
  REDIS_URL: z.string().url().default('redis://localhost:6379'),
  WHATSAPP_API_VERSION: z.string().default('v21.0'),
  WHATSAPP_PHONE_NUMBER_ID: z.string().min(1),
  WHATSAPP_ACCESS_TOKEN: z.string().min(1),
  WHATSAPP_VERIFY_TOKEN: z.string().min(1),
  WHATSAPP_APP_SECRET: z.string().min(1),
  ANTHROPIC_MODEL: z.string().min(1).default('claude-opus-5-5'),
  ANTHROPIC_EFFORT: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('medium'),
  MEDIA_AUDIO_MAX_BYTES: z.coerce.number().int().positive().default(5 * 1024 * 1024),
  MEDIA_AUDIO_MAX_SECONDS: z.coerce.number().int().positive().default(180),
  MEDIA_IMAGE_MAX_BYTES: z.coerce.number().int().positive().default(5 * 1024 * 1024),
  MEDIA_DOCUMENT_MAX_BYTES: z.coerce.number().int().positive().default(2 * 1024 * 1024),
  TRANSCRIPTION_API_URL: emptyAsUndefined(z.string().url().optional()),
  TRANSCRIPTION_API_KEY: emptyAsUndefined(z.string().min(1).optional()),
  TRANSCRIPTION_MODEL: z.string().min(1).default('whisper-1'),
  STRIPE_SECRET_KEY: emptyAsUndefined(z.string().min(1).optional()),
  STRIPE_WEBHOOK_SECRET: emptyAsUndefined(z.string().min(1).optional()),
  STRIPE_PRICE_PRO: emptyAsUndefined(z.string().min(1).optional()),
  STRIPE_PRICE_FAMILY: emptyAsUndefined(z.string().min(1).optional()),
  STRIPE_TRIAL_DAYS: z.coerce.number().int().min(0).default(14),
  APP_URL: z.string().url().default('http://localhost:3000'),
  TERMS_VERSION: z.string().min(1).default('2026-12-01'),
  TERMS_URL: z.string().url().default('http://localhost:3000/termos'),
  PRIVACY_URL: z.string().url().default('http://localhost:3000/privacidade'),
  WEBHOOK_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(600),
  WEBHOOK_RATE_LIMIT_WINDOW: z.string().default('1 minute'),
  // Observabilidade
  SENTRY_DSN: emptyAsUndefined(z.string().url().optional()),
  SENTRY_ENVIRONMENT: emptyAsUndefined(z.string().min(1).optional()),
  ADMIN_ALERT_WEBHOOK_URL: emptyAsUndefined(z.string().url().optional()),
  /** URL de ping do dead-man switch externo (Healthchecks, Better Stack...). */
  DEADMAN_PING_URL: emptyAsUndefined(z.string().url().optional()),
  /** Teto diário de custo de IA por usuário, em US$ (0 = sem teto). */
  LLM_DAILY_CAP_USD: z.coerce.number().min(0).default(1),
  /** JSON opcional sobrescrevendo preços: {"claude-opus-5-5":{"input":4,"output":20,"cacheRead":0.2,"cacheWrite":5}}. */
  LLM_PRICES: emptyAsUndefined(z.string().optional()),
  RETENTION_DAYS: z.coerce.number().int().min(30).default(90),
  // HTTP
  /** Proxies à frente do worker: vazio/false = nenhum; número = saltos; "true"; ou lista de IPs/CIDRs separada por vírgula. */
  TRUST_PROXY: z
    .string()
    .optional()
    .transform((v): boolean | number | string[] => {
      const t = v?.trim() ?? '';
      if (t === '' || t === 'false') return false;
      if (t === 'true') return true;
      if (/^\d+$/.test(t)) return Number(t);
      return t.split(',').map((x) => x.trim()).filter(Boolean);
    }),
  HTTP_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(300),
}).superRefine((env, ctx) => {
  if (env.NODE_ENV !== 'production') return;
  // Em produção, links que vão para o usuário precisam ser HTTPS públicos (o padrão é localhost).
  for (const key of ['APP_URL', 'TERMS_URL', 'PRIVACY_URL'] as const) {
    const u = new URL(env[key]);
    if (u.protocol !== 'https:' || ['localhost', '127.0.0.1'].includes(u.hostname)) {
      ctx.addIssue({ code: 'custom', path: [key], message: `${key} precisa ser https e público em produção` });
    }
  }
  if (env.STRIPE_SECRET_KEY && !env.STRIPE_WEBHOOK_SECRET) {
    ctx.addIssue({ code: 'custom', path: ['STRIPE_WEBHOOK_SECRET'], message: 'STRIPE_WEBHOOK_SECRET é obrigatório com STRIPE_SECRET_KEY' });
  }
  if (env.STRIPE_SECRET_KEY?.startsWith('sk_test_')) {
    ctx.addIssue({ code: 'custom', path: ['STRIPE_SECRET_KEY'], message: 'chave de teste do Stripe em produção' });
  }
});

export type Env = z.infer<typeof EnvSchema>;

let cached: Env | undefined;

/** Lê e valida as variáveis de ambiente (lazy, para não quebrar testes que não precisam delas). */
/** Exportado para teste. */
export const parseEnv = (src: Record<string, string | undefined>) => EnvSchema.parse(src);

export function getEnv(): Env {
  cached ??= EnvSchema.parse(process.env);
  return cached;
}
