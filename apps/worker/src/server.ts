import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { extractInboundJobs, WebhookPayloadSchema, type InboundJob } from './whatsapp/payload.js';
import { verifySignature } from './whatsapp/signature.js';
import { webRoutes, type WebRoutesDeps } from './web/routes.js';

export interface ServerOptions {
  appSecret: string;
  verifyToken: string;
  enqueueInbound: (jobs: InboundJob[]) => Promise<void>;
  rateLimit?: { max: number; timeWindow: string | number };
  /** Quando informado, o rate limit é compartilhado entre instâncias via Redis. */
  redis?: Redis;
  logger?: boolean;
  /** Webhook do Stripe: recebe o corpo bruto e o header Stripe-Signature; devolve o status HTTP. */
  stripeWebhook?: (raw: Buffer, signature: string | undefined) => Promise<{ status: number }>;
  /** API do painel web em /web/* (o Next.js faz proxy para cá, então o cookie é da mesma origem). */
  web?: WebRoutesDeps;
  /** /health detalhado (banco, Redis, heartbeat, fila). Ausente = só { ok: true }. */
  health?: () => Promise<{ httpStatus: number; body: unknown }>;
  /** Erros 5xx não tratados (Sentry). */
  onError?: (err: unknown) => void;
  /**
   * Proxies confiáveis à frente do worker (load balancer, Next.js): sem isso o IP do rate limit é o do proxy
   * e todo mundo divide o mesmo balde. Número de saltos ou lista de IPs/CIDRs. Padrão: nenhum.
   */
  trustProxy?: boolean | number | string | string[];
  /** Limite padrão por IP para rotas sem limite próprio (painel, Stripe, health). */
  globalRateLimit?: { max: number; timeWindow: string | number };
  /** HSTS só faz sentido atrás de HTTPS (produção). */
  hsts?: boolean;
}

/**
 * Headers de segurança de toda resposta do worker. Ele só serve JSON, PDF e texto (nada de HTML),
 * então a CSP fecha tudo; CORS não é habilitado de propósito: o painel fala com o worker pela mesma
 * origem (proxy do Next.js), e o navegador bloqueia leitura de qualquer outra origem.
 */
export function securityHeaders(hsts: boolean): Record<string, string> {
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    ...(hsts ? { 'Strict-Transport-Security': 'max-age=63072000; includeSubDomains' } : {}),
  };
}

/** Confia nos `n` proxies mais próximos (X-Forwarded-For lido da direita para a esquerda). */
const hopsTrust = (n: number) => (_addr: string, hop: number) => hop < n;

/** Querystring fora dos logs: o GET /webhook traz o hub.verify_token. */
const pathOnly = (url: string) => url.split('?')[0]!;

export async function buildServer(opts: ServerOptions): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opts.logger
      ? {
          serializers: {
            req: (req: { method: string; url: string; id: string }) => ({ method: req.method, url: pathOnly(req.url), reqId: req.id }),
          },
        }
      : false,
    bodyLimit: 1024 * 1024,
    trustProxy: typeof opts.trustProxy === 'number' ? hopsTrust(opts.trustProxy) : (opts.trustProxy ?? false),
    // Conexões lentas (slowloris) não seguram o worker.
    requestTimeout: 30_000,
    connectionTimeout: 60_000,
  });

  const headers = securityHeaders(opts.hsts ?? false);
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.headers(headers);
    return payload;
  });

  // Mantém o corpo bruto (Buffer): a assinatura é calculada sobre os bytes exatos.
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });

  await app.register(rateLimit, {
    global: true,
    max: opts.globalRateLimit?.max ?? 300,
    timeWindow: opts.globalRateLimit?.timeWindow ?? '1 minute',
    ...(opts.redis ? { redis: opts.redis, nameSpace: 'rl:http:' } : {}),
    errorResponseBuilder: (_req, ctx) => ({
      statusCode: 429,
      error: 'muitas requisições',
      message: `Muitas requisições. Tente de novo em ${Math.ceil(ctx.ttl / 1000)} s.`,
    }),
  });

  const routeRateLimit = {
    max: opts.rateLimit?.max ?? 600,
    timeWindow: opts.rateLimit?.timeWindow ?? '1 minute',
  };

  app.get('/health', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!opts.health) return { ok: true };
    try {
      const { httpStatus, body } = await opts.health();
      return reply.code(httpStatus).send(body);
    } catch {
      return reply.code(503).send({ status: 'down' });
    }
  });

  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    if (status >= 500) {
      opts.onError?.(err);
      req.log.error({ err: err.message, url: pathOnly(req.url) }, 'http: erro não tratado');
    }
    return reply.code(status).send({ error: status >= 500 ? 'erro interno' : err.message });
  });

  app.get('/webhook', { config: { rateLimit: routeRateLimit } }, async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    if (q['hub.mode'] === 'subscribe' && q['hub.verify_token'] === opts.verifyToken && q['hub.challenge']) {
      return reply.code(200).type('text/plain').send(q['hub.challenge']);
    }
    return reply.code(403).send();
  });

  app.post('/webhook', { config: { rateLimit: routeRateLimit } }, async (req, reply) => {
    const raw = req.body;
    if (!Buffer.isBuffer(raw)) return reply.code(415).send();

    const signature = req.headers['x-hub-signature-256'];
    if (!verifySignature(raw, typeof signature === 'string' ? signature : undefined, opts.appSecret)) {
      req.log.warn('webhook: assinatura inválida');
      return reply.code(401).send();
    }

    let json: unknown;
    try {
      json = JSON.parse(raw.toString('utf8'));
    } catch {
      return reply.code(400).send();
    }

    const parsed = WebhookPayloadSchema.safeParse(json);
    // Payload assinado mas em formato inesperado: confirmamos para a Meta não reenviar em loop.
    if (!parsed.success) {
      req.log.warn({ issues: parsed.error.issues.length }, 'webhook: payload não reconhecido');
      return reply.code(200).send();
    }

    const jobs = extractInboundJobs(parsed.data);

    // Responde 200 imediatamente; o enfileiramento segue em seguida.
    reply.code(200).send();
    if (jobs.length > 0) {
      try {
        await opts.enqueueInbound(jobs);
      } catch (err) {
        req.log.error({ err, count: jobs.length }, 'webhook: falha ao enfileirar mensagens');
      }
    }
    return reply;
  });

  // O Stripe reenvia com backoff; o limite só segura abuso (a assinatura já barra o resto).
  app.post('/stripe/webhook', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req, reply) => {
    if (!opts.stripeWebhook) return reply.code(404).send();
    const raw = req.body;
    if (!Buffer.isBuffer(raw)) return reply.code(415).send();
    const sig = req.headers['stripe-signature'];
    const { status } = await opts.stripeWebhook(raw, typeof sig === 'string' ? sig : undefined);
    return reply.code(status).send();
  });

  if (opts.web) {
    const web = opts.web;
    await app.register((instance) => webRoutes(instance, web), { prefix: '/web' });
  }

  return app;
}
