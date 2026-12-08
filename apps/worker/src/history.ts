import type { Redis } from 'ioredis';

/** Turno curto de conversa: só texto (sem tool_use/thinking), para dar contexto entre mensagens. */
export interface HistoryTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface HistoryStore {
  get(userId: string): Promise<HistoryTurn[]>;
  /** Acrescenta turnos e mantém só os últimos `max`. */
  append(userId: string, turns: HistoryTurn[]): Promise<void>;
}

export const HISTORY_MAX = 10;
export const HISTORY_TTL_SECONDS = 24 * 60 * 60;

const key = (userId: string) => `hist:${userId}`;

/** Garante que o histórico comece com "user" (a API exige) depois do corte. */
export function sanitizeHistory(turns: HistoryTurn[]): HistoryTurn[] {
  const first = turns.findIndex((t) => t.role === 'user');
  return first === -1 ? [] : turns.slice(first);
}

export function createRedisHistory(redis: Redis, max = HISTORY_MAX, ttl = HISTORY_TTL_SECONDS): HistoryStore {
  return {
    async get(userId) {
      const raw = await redis.lrange(key(userId), 0, -1);
      const turns = raw.flatMap((r) => {
        try {
          const t = JSON.parse(r) as HistoryTurn;
          return (t.role === 'user' || t.role === 'assistant') && typeof t.content === 'string' ? [t] : [];
        } catch {
          return [];
        }
      });
      return sanitizeHistory(turns);
    },
    async append(userId, turns) {
      if (turns.length === 0) return;
      await redis
        .multi()
        .rpush(key(userId), ...turns.map((t) => JSON.stringify(t)))
        .ltrim(key(userId), -max, -1)
        .expire(key(userId), ttl)
        .exec();
    },
  };
}

export function createMemoryHistory(max = HISTORY_MAX): HistoryStore & { data: Map<string, HistoryTurn[]> } {
  const data = new Map<string, HistoryTurn[]>();
  return {
    data,
    async get(userId) {
      return sanitizeHistory([...(data.get(userId) ?? [])]);
    },
    async append(userId, turns) {
      data.set(userId, [...(data.get(userId) ?? []), ...turns].slice(-max));
    },
  };
}
