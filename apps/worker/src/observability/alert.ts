import type { Redis } from 'ioredis';
import { scrubString } from './sentry.js';

export type AlertLevel = 'info' | 'warn' | 'error';

/** Evita repetir o mesmo alerta (mesma chave) dentro de uma janela. */
export interface DedupeStore {
  claim(key: string, ttlSeconds: number): Promise<boolean>;
}

export function createRedisDedupe(redis: Pick<Redis, 'set'>): DedupeStore {
  return {
    async claim(key, ttl) {
      return (await redis.set(`alert:${key}`, '1', 'EX', ttl, 'NX')) === 'OK';
    },
  };
}

export function createMemoryDedupe(now: () => number = Date.now): DedupeStore {
  const until = new Map<string, number>();
  return {
    async claim(key, ttl) {
      const t = now();
      if ((until.get(key) ?? 0) > t) return false;
      until.set(key, t + ttl * 1000);
      return true;
    },
  };
}

export interface Alerter {
  /** Envia ao webhook de admin. Nunca lança; devolve se enviou. */
  alert(text: string, opts?: { level?: AlertLevel; key?: string; ttlSeconds?: number }): Promise<boolean>;
}

const ICON: Record<AlertLevel, string> = { info: 'ℹ️', warn: '⚠️', error: '🚨' };

/**
 * alertAdmin por webhook (Slack, Discord ou compatível: envia `text` e `content`).
 * O texto passa por scrubString: alertas nunca levam telefone, valores ou tokens — só ids e contagens.
 */
export function createAlerter(deps: {
  webhookUrl?: string;
  environment: string;
  fetch?: typeof fetch;
  dedupe?: DedupeStore;
  log?: { warn: (obj: object, msg: string) => void; info?: (obj: object, msg: string) => void };
}): Alerter {
  const doFetch = deps.fetch ?? fetch;
  const dedupe = deps.dedupe ?? createMemoryDedupe();
  return {
    async alert(text, opts = {}) {
      const level = opts.level ?? 'warn';
      try {
        if (opts.key && !(await dedupe.claim(opts.key, opts.ttlSeconds ?? 3600))) return false;
        const body = `${ICON[level]} [${deps.environment}] ${scrubString(text)}`;
        if (!deps.webhookUrl) {
          deps.log?.warn({ level, key: opts.key }, 'alerta (ADMIN_ALERT_WEBHOOK_URL não configurada)');
          return false;
        }
        const res = await doFetch(deps.webhookUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: body, content: body }),
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) {
          deps.log?.warn({ status: res.status, key: opts.key }, 'alerta: webhook respondeu com erro');
          return false;
        }
        return true;
      } catch (err) {
        deps.log?.warn({ err: (err as Error).message, key: opts.key }, 'alerta: falha ao enviar');
        return false;
      }
    },
  };
}
