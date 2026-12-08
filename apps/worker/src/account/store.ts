import type { Redis } from 'ioredis';

/** Exclusão de conta em andamento: 1ª confirmação ("EXCLUIR") e 2ª (código de 4 dígitos). */
export interface DeletionState {
  stage: 'confirm1' | 'confirm2';
  code?: string;
}

export interface AccountStore {
  getDeletion(userId: string): Promise<DeletionState | null>;
  setDeletion(userId: string, state: DeletionState): Promise<void>;
  clearDeletion(userId: string): Promise<void>;
  /** Limite de exportações: true se pode exportar agora (reserva a janela). */
  claimExport(userId: string): Promise<boolean>;
  releaseExport(userId: string): Promise<void>;
}

/** Cada etapa da exclusão expira em 10 min. */
export const DELETION_TTL_SECONDS = 10 * 60;
/** Uma exportação a cada 10 min. */
export const EXPORT_COOLDOWN_SECONDS = 10 * 60;

const delKey = (id: string) => `account:delete:${id}`;
const expKey = (id: string) => `account:export:${id}`;

export function createRedisAccountStore(redis: Redis): AccountStore {
  return {
    async getDeletion(userId) {
      const raw = await redis.get(delKey(userId));
      if (!raw) return null;
      try {
        const s = JSON.parse(raw) as DeletionState;
        return s.stage === 'confirm1' || s.stage === 'confirm2' ? s : null;
      } catch {
        return null;
      }
    },
    async setDeletion(userId, state) {
      await redis.set(delKey(userId), JSON.stringify(state), 'EX', DELETION_TTL_SECONDS);
    },
    async clearDeletion(userId) {
      await redis.del(delKey(userId));
    },
    async claimExport(userId) {
      return (await redis.set(expKey(userId), '1', 'EX', EXPORT_COOLDOWN_SECONDS, 'NX')) === 'OK';
    },
    async releaseExport(userId) {
      await redis.del(expKey(userId));
    },
  };
}

export function createMemoryAccountStore() {
  const deletions = new Map<string, DeletionState>();
  const exports = new Set<string>();
  const store: AccountStore = {
    async getDeletion(userId) {
      return deletions.get(userId) ?? null;
    },
    async setDeletion(userId, state) {
      deletions.set(userId, state);
    },
    async clearDeletion(userId) {
      deletions.delete(userId);
    },
    async claimExport(userId) {
      if (exports.has(userId)) return false;
      exports.add(userId);
      return true;
    },
    async releaseExport(userId) {
      exports.delete(userId);
    },
  };
  return Object.assign(store, { deletions, exports });
}

/**
 * Chaves do Redis ligadas ao usuário, apagadas na exclusão da conta. Ao criar uma nova chave
 * por usuário, inclua aqui.
 */
export const userCacheKeys = (id: string) => [`hist:${id}`, `pending:receipt:${id}`, delKey(id), expKey(id)];

export async function purgeUserCache(redis: Redis, userId: string): Promise<void> {
  await redis.del(...userCacheKeys(userId));
}
