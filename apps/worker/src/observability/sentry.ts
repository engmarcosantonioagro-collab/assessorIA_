import * as Sentry from '@sentry/node';
import type { Breadcrumb, ErrorEvent } from '@sentry/node';

/**
 * Limpeza de PII antes de qualquer envio ao Sentry (CLAUDE.md: nada de telefone, nome, conteúdo de
 * mensagens ou valores). Identificação só por `user.id`.
 */

/** Chaves cujo valor nunca sai: curtas por igualdade, longas por substring (sem caixa). */
const EXACT_KEYS = new Set(['to', 'from', 'name', 'nome', 'text', 'body', 'data', 'input', 'content', 'message', 'payload', 'caption', 'prompt']);
const SUBSTR_KEYS = [
  'phone', 'telefone', 'wa_id', 'profilename', 'transcript', 'description', 'descricao', 'merchant', 'amount', 'cents', 'valor',
  'token', 'secret', 'password', 'cookie', 'authorization', 'email', 'cpf', 'address', 'endereco',
];
const isSensitiveKey = (k: string) => {
  const key = k.toLowerCase();
  return EXACT_KEYS.has(key) || SUBSTR_KEYS.some((s) => key.includes(s));
};

const PATTERNS: [RegExp, string][] = [
  [/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[email]'],
  [/\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g, '[cpf]'],
  [/(?:\+?55\s?)?(?:\(?\d{2}\)?\s?)?9?\d{4}[-\s]?\d{4}\b/g, '[telefone]'],
  [/\b\d{10,15}\b/g, '[numero]'],
  [/R\$\s?-?[\d.]+(?:,\d{2})?/g, '[valor]'],
  [/\b(?:Bearer|Basic)\s+[\w.~+/=-]+/gi, '[credencial]'],
  [/\b(?:sk|rk|pk|whsec)_(?:live|test)?_?[\w]{6,}/g, '[credencial]'],
  [/([?&#](?:t|[\w.]*(?:token|code|key|secret|signature))=)[^&\s]+/gi, '$1[removido]'],
];

/** Mascara telefone, CPF, e-mail, valores em R$, tokens e números longos num texto. */
export function scrubString(s: string): string {
  let out = s;
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out.length > 2000 ? `${out.slice(0, 2000)}…` : out;
}

/** Limpa recursivamente: remove chaves sensíveis e mascara strings. */
export function scrubValue(v: unknown, depth = 0): unknown {
  if (depth > 6) return '[profundo]';
  if (typeof v === 'string') return scrubString(v);
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => scrubValue(x, depth + 1));
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      if (isSensitiveKey(k)) out[k] = '[removido]';
      // URLs: só o caminho (query e fragmento podem levar token).
      else if (/url$/i.test(k) && typeof val === 'string') out[k] = scrubString(val.split(/[?#]/)[0]!);
      else out[k] = scrubValue(val, depth + 1);
    }
    return out;
  }
  return v;
}

export function scrubBreadcrumb(b: Breadcrumb): Breadcrumb | null {
  // Logs do console podem carregar qualquer coisa; não vão para o Sentry.
  if (b.category === 'console') return null;
  return {
    ...b,
    ...(b.message ? { message: scrubString(b.message) } : {}),
    ...(b.data ? { data: scrubValue(b.data) as Record<string, unknown> } : {}),
  };
}

export function scrubEvent(event: ErrorEvent): ErrorEvent {
  const e: ErrorEvent = { ...event };
  if (e.request) {
    e.request = {
      method: e.request.method,
      // Só o caminho: query e fragmento podem ter token.
      url: e.request.url ? scrubString(e.request.url.split(/[?#]/)[0]!) : undefined,
    };
  }
  e.user = e.user?.id ? { id: String(e.user.id) } : undefined;
  delete e.server_name;
  if (e.message) e.message = scrubString(e.message);
  if (e.logentry) e.logentry = { message: e.logentry.message ? scrubString(e.logentry.message) : undefined };
  if (e.exception?.values) {
    e.exception = {
      values: e.exception.values.map((x) => ({
        ...x,
        ...(x.value ? { value: scrubString(x.value) } : {}),
        ...(x.stacktrace?.frames
          ? { stacktrace: { ...x.stacktrace, frames: x.stacktrace.frames.map(({ vars: _vars, pre_context: _p, post_context: _q, context_line: _c, ...f }) => f) } }
          : {}),
      })),
    };
  }
  if (e.extra) e.extra = scrubValue(e.extra) as Record<string, unknown>;
  if (e.contexts) e.contexts = scrubValue(e.contexts) as typeof e.contexts;
  if (e.tags) e.tags = scrubValue(e.tags) as typeof e.tags;
  if (e.breadcrumbs) e.breadcrumbs = e.breadcrumbs.map(scrubBreadcrumb).filter((b): b is Breadcrumb => b !== null);
  return e;
}

let enabled = false;

/** Inicializa o Sentry (sem DSN = desligado; captureError vira no-op). */
export function initSentry(opts: { dsn?: string; environment: string; release?: string }): boolean {
  if (!opts.dsn) return false;
  Sentry.init({
    dsn: opts.dsn,
    environment: opts.environment,
    release: opts.release,
    sendDefaultPii: false,
    // Sem traces/profiling: só erros.
    tracesSampleRate: 0,
    maxBreadcrumbs: 30,
    beforeSend: (event) => scrubEvent(event),
    beforeBreadcrumb: (b) => scrubBreadcrumb(b),
  });
  enabled = true;
  return true;
}

/** Envia um erro ao Sentry identificando só o usuário por id. Nunca lança. */
export function captureError(err: unknown, ctx: { userId?: string; tags?: Record<string, string>; extra?: Record<string, unknown> } = {}): void {
  if (!enabled) return;
  try {
    Sentry.withScope((scope) => {
      if (ctx.userId) scope.setUser({ id: ctx.userId });
      if (ctx.tags) scope.setTags(ctx.tags);
      if (ctx.extra) scope.setExtras(ctx.extra);
      Sentry.captureException(err);
    });
  } catch {
    // observabilidade nunca derruba o fluxo
  }
}

export async function flushSentry(timeoutMs = 2000): Promise<void> {
  if (enabled) await Sentry.flush(timeoutMs).catch(() => undefined);
}
