import { PrismaClient } from '@assessoria/db';
import { Redis } from 'ioredis';
import { randomBytes } from 'node:crypto';
import { inject } from 'vitest';
import { encrypt, hashPhone } from '../../crypto.js';

process.env.ENCRYPTION_KEY ??= randomBytes(32).toString('base64');
process.env.PHONE_HASH_KEY ??= randomBytes(32).toString('base64');

/** Clientes compartilhados pelos testes de integração (o setup.ts limpa e desconecta). */
export const prisma = new PrismaClient({ datasourceUrl: inject('databaseUrl') });
export const redis = new Redis(inject('redisUrl'), { maxRetriesPerRequest: 1, lazyConnect: true });

/** Esvazia todas as tabelas (menos o histórico de migrations) entre testes. */
export async function resetDb(prisma: PrismaClient): Promise<void> {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  if (tables.length) {
    await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);
  }
}

let phoneSeq = 0;
/** Usuário real (telefone cifrado + hash), já com os termos aceitos. */
export async function createUser(prisma: PrismaClient, data: Record<string, unknown> = {}) {
  const phone = `55679${String(++phoneSeq).padStart(8, '0')}`;
  return prisma.user.create({
    data: {
      phoneEnc: encrypt(phone),
      phoneHash: hashPhone(phone),
      name: `Pessoa ${phoneSeq}`,
      onboardingStep: 'DONE',
      termsVersion: '2026-12-01',
      termsAcceptedAt: new Date('2026-11-01T12:00:00Z'),
      ...data,
    },
  });
}
