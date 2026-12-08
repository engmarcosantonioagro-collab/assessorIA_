import type { PrismaClient, User } from '@assessoria/db';
import { DateTime } from 'luxon';
import { DEFAULT_TZ } from '../dates.js';

export type LlmFeature = 'chat' | 'receipt' | 'categorize';

/** Preço em US$ por milhão de tokens. Escrita de cache = 5 min (1,25× a entrada). */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * Tabela padrão (preços públicos da Anthropic em dez/2026). Sobrescreva com LLM_PRICES (JSON) quando mudar.
 * Haiku 5.5: preço para prompts de até 100K tokens; leitura de cache estimada em 0,1× da entrada.
 */
export const DEFAULT_PRICES: Record<string, ModelPrice> = {
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
};

export interface UsageLike {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

/** Preço do modelo (aceita ids com sufixo de data). Desconhecido → o mais caro da tabela (estimativa conservadora). */
export function priceFor(model: string, prices: Record<string, ModelPrice> = DEFAULT_PRICES): { price: ModelPrice; known: boolean } {
  const key = Object.keys(prices)
    .sort((a, b) => b.length - a.length)
    .find((k) => model === k || model.startsWith(`${k}-`));
  if (key) return { price: prices[key]!, known: true };
  const priciest = Object.values(prices).reduce((a, b) => (b.output > a.output ? b : a));
  return { price: priciest, known: false };
}

/** Custo em micro-dólares (inteiro). US$/MTok × tokens = micro-dólares. */
export function costMicros(usage: UsageLike, price: ModelPrice): number {
  return Math.round(
    usage.input_tokens * price.input +
      usage.output_tokens * price.output +
      (usage.cache_read_input_tokens ?? 0) * price.cacheRead +
      (usage.cache_creation_input_tokens ?? 0) * price.cacheWrite,
  );
}

/** "US$ 1,23" (painel interno; o usuário nunca vê custos). */
export function usd(micros: number): string {
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 4 })
    .format(micros / 1_000_000)
    .replace(/ /g, ' ');
}

export interface UsageTracker {
  /** Registra uma resposta do modelo. Nunca lança. */
  track(call: { userId: string | null; feature: LlmFeature; response: { model: string; usage: UsageLike } }): Promise<void>;
}

export function createUsageTracker(deps: {
  db: Pick<PrismaClient, 'llmUsage'>;
  prices?: Record<string, ModelPrice>;
  now?: () => Date;
  log?: { warn: (obj: object, msg: string) => void };
}): UsageTracker {
  const warned = new Set<string>();
  return {
    async track({ userId, feature, response }) {
      try {
        const { price, known } = priceFor(response.model, deps.prices);
        if (!known && !warned.has(response.model)) {
          warned.add(response.model);
          deps.log?.warn({ model: response.model }, 'usage: modelo sem preço na tabela (usando o mais caro)');
        }
        const u = response.usage;
        await deps.db.llmUsage.create({
          data: {
            userId,
            feature,
            model: response.model,
            inputTokens: u.input_tokens,
            outputTokens: u.output_tokens,
            cacheReadTokens: u.cache_read_input_tokens ?? 0,
            cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
            costMicros: costMicros(u, price),
            ...(deps.now ? { createdAt: deps.now() } : {}),
          },
        });
      } catch (err) {
        deps.log?.warn({ userId, feature, err: (err as Error).message }, 'usage: falha ao registrar');
      }
    },
  };
}

/** Gasto de IA do usuário hoje (dia no fuso dele) e se passou do teto diário. */
export async function overDailyCap(
  db: Pick<PrismaClient, 'llmUsage'>,
  u: Pick<User, 'id' | 'timezone'>,
  opts: { capMicros: number; now?: Date },
): Promise<{ over: boolean; spentMicros: number }> {
  if (opts.capMicros <= 0) return { over: false, spentMicros: 0 };
  const zone = DateTime.local().setZone(u.timezone).isValid ? u.timezone : DEFAULT_TZ;
  const start = DateTime.fromJSDate(opts.now ?? new Date(), { zone }).startOf('day').toJSDate();
  const rows = await db.llmUsage.findMany({ where: { userId: u.id, createdAt: { gte: start } }, select: { costMicros: true } });
  const spentMicros = rows.reduce((n, r) => n + r.costMicros, 0);
  return { over: spentMicros >= opts.capMicros, spentMicros };
}

export function parsePrices(json: string | undefined): Record<string, ModelPrice> {
  if (!json) return DEFAULT_PRICES;
  const parsed = JSON.parse(json) as Record<string, ModelPrice>;
  return { ...DEFAULT_PRICES, ...parsed };
}
