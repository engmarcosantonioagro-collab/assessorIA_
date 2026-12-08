// Painel sem banco: API /web com dados fictícios em memória (porta 3001 ou PORT). Só para desenvolvimento.
// Uso: pnpm --filter worker dev:web-mock  (e, em outro terminal, pnpm --filter web dev). Abra o link LOGIN impresso.
import { DateTime } from 'luxon';
import { buildServer } from '../src/server.js';
import { createFakeWebDb } from '../src/test/fake-db.js';
import { createLoginLink } from '../src/web/auth.js';

// Origem do painel (checagem de Origin e links de login). Outra porta: APP_URL=http://localhost:3006
const appUrl = process.env.APP_URL ?? 'http://localhost:3000';

const fake = createFakeWebDb();
const u = await fake.base.raw.user.create({ data: { phoneHash: 'demo', name: 'Ana Paula', termsAcceptedAt: new Date() } as never });
const zone = 'America/Campo_Grande';
const now = DateTime.now().setZone(zone);
const at = (d: DateTime) => d.set({ hour: 12 }).toJSDate();
const E: [number, string, string, number][] = [
  [52300, 'MERCADO', 'Supermercado Central', 1], [18990, 'ALIMENTACAO', 'Restaurante Sabor', 2], [2390, 'TRANSPORTE', 'Uber', 2],
  [5590, 'ASSINATURAS', 'Netflix', 3], [120000, 'MORADIA', 'Aluguel', 4], [8990, 'SAUDE', 'Farmácia Saúde', 5],
  [21045, 'TRANSPORTE', 'Posto Estrada Real', 6], [9900, 'LAZER', 'Cinema', 0], [31000, 'LAZER', 'Show', 1], [4580, 'ALIMENTACAO', 'Padaria São José', 0],
];
for (const [c, cat, d, ago] of E) await fake.fin.expense.create({ data: { userId: u.id, amountCents: c, category: cat, description: d, paidAt: at(now.minus({ days: ago })) } });
for (const [c, cat, d] of [[150000, 'MORADIA', 'Aluguel'], [60000, 'MERCADO', 'Mercado'], [30000, 'LAZER', 'Viagem curta']] as const)
  await fake.fin.expense.create({ data: { userId: u.id, amountCents: c, category: cat, description: d, paidAt: at(now.minus({ months: 1 })) } });
await fake.fin.income.create({ data: { userId: u.id, amountCents: 500000, category: 'SALARIO', description: 'Salário', receivedAt: at(now.startOf('month').plus({ days: 4 })) } });
await fake.fin.income.create({ data: { userId: u.id, amountCents: 80000, category: 'FREELA', description: 'Freela site', receivedAt: at(now.minus({ days: 1 })) } });
await fake.fin.goal.create({ data: { userId: u.id, category: 'LAZER', monthlyLimitCents: 40000 } });
await fake.fin.goal.create({ data: { userId: u.id, category: 'MERCADO', monthlyLimitCents: 90000 } });
await fake.fin.goal.create({ data: { userId: u.id, category: null, monthlyLimitCents: 250000 } });

const app = await buildServer({ appSecret: 'x', verifyToken: 'x', enqueueInbound: async () => {}, web: { db: fake.db, appUrl } });
await app.listen({ port: Number(process.env.PORT ?? 3001), host: '127.0.0.1' });
for (let i = 0; i < 3; i++) console.log('LOGIN', await createLoginLink(fake.db, u.id, appUrl, new Date()));
