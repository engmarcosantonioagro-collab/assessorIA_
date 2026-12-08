import { afterAll, beforeEach } from 'vitest';
import { prisma, redis, resetDb } from './db.js';

// Cada teste começa com o banco e o Redis vazios; o schema (migrations) continua lá.
beforeEach(async () => {
  await resetDb(prisma);
  if (redis.status === 'wait') await redis.connect();
  await redis.flushdb();
});

afterAll(async () => {
  await prisma.$disconnect();
  redis.disconnect();
});
