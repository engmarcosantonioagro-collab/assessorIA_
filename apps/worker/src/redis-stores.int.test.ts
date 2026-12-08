import { describe, expect, it } from 'vitest';
import { createRedisAccountStore, purgeUserCache, userCacheKeys } from './account/store.js';
import { createRedisHistory } from './history.js';
import { createRedisPendingStore } from './receipts/pending.js';
import { redis } from './test/integration/db.js';


describe('stores no Redis real', () => {
  it('claimExport é atômico (NX): de dez pedidos simultâneos, um só reserva', async () => {
    const store = createRedisAccountStore(redis);
    const claims = await Promise.all(Array.from({ length: 10 }, () => store.claimExport('u1')));
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await redis.ttl('account:export:u1')).toBeGreaterThan(0);
    await store.releaseExport('u1');
    expect(await store.claimExport('u1')).toBe(true);
  });

  it('exclusão em andamento expira e ignora estado corrompido', async () => {
    const store = createRedisAccountStore(redis);
    await store.setDeletion('u1', { stage: 'confirm2', code: '1234' });
    expect(await store.getDeletion('u1')).toEqual({ stage: 'confirm2', code: '1234' });
    expect(await redis.ttl('account:delete:u1')).toBeLessThanOrEqual(600);
    await redis.set('account:delete:u1', '{quebrado');
    expect(await store.getDeletion('u1')).toBeNull();
  });

  it('histórico mantém os últimos N turnos, começa por "user" e tem TTL', async () => {
    const h = createRedisHistory(redis, 3);
    await h.append('u1', [
      { role: 'user', content: 'a' },
      { role: 'assistant', content: 'b' },
      { role: 'user', content: 'c' },
      { role: 'assistant', content: 'd' },
    ]);
    expect(await h.get('u1')).toEqual([{ role: 'user', content: 'c' }, { role: 'assistant', content: 'd' }]);
    expect(await redis.ttl('hist:u1')).toBeGreaterThan(0);
  });

  it('comprovante pendente expira e "excluir conta" limpa todas as chaves do usuário', async () => {
    const pending = createRedisPendingStore(redis, 1);
    await pending.set('u1', { merchant: 'Padaria', totalCents: 1250, date: '2026-12-08', category: 'ALIMENTACAO' });
    expect(await pending.get('u1')).toMatchObject({ totalCents: 1250 });
    await new Promise((r) => setTimeout(r, 1100));
    expect(await pending.get('u1')).toBeNull();

    for (const k of userCacheKeys('u2')) await redis.set(k, '1');
    await redis.set('hist:u3', '1');
    await purgeUserCache(redis, 'u2');
    expect(await redis.exists(...userCacheKeys('u2'))).toBe(0);
    expect(await redis.exists('hist:u3')).toBe(1);
  });
});
