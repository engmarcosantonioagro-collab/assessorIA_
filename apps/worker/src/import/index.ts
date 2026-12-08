import { createHash } from 'node:crypto';
import type { EntryKind, ExpenseCategory, IncomeCategory, PrismaClient, User } from '@assessoria/db';
import { DateTime } from 'luxon';
import { DEFAULT_TZ } from '../dates.js';
import { categorizeWithCache, IGNORE, type Categorizer } from './categorize.js';
import { decodeOfx, looksLikeOfx, parseOfx } from './ofx.js';
import { parseCsv } from './csv.js';
import { cleanDesc, normDesc } from './normalize.js';
import { StatementParseError, type ParsedStatement } from './types.js';

export { normDesc } from './normalize.js';
export { parseOfx } from './ofx.js';
export { parseCsv } from './csv.js';
export { createCategorizer, IGNORE } from './categorize.js';
export { StatementParseError } from './types.js';

/** Limite de lançamentos por arquivo (um extrato anual de conta movimentada cabe com folga). */
export const MAX_TRANSACTIONS = 3_000;

export class StatementTooLargeError extends Error {
  constructor() {
    super('extrato com lançamentos demais');
    this.name = 'StatementTooLargeError';
  }
}

export interface ImportResult {
  inserted: number;
  /** Já importados antes (dedupe) + ignorados (fatura, transferência própria, investimento, valor zero). */
  skipped: number;
}

export type ImportDb = Pick<PrismaClient, 'expense' | 'income' | 'categoryCache'>;

export interface ImporterDeps {
  db: ImportDb;
  categorizer: Categorizer;
  log?: { warn: (obj: object, msg: string) => void };
}

/** Escolhe o parser pela extensão; sem extensão conhecida, pelo conteúdo. */
export function parseStatement(buf: Buffer, filename: string): ParsedStatement {
  const ext = /\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase();
  if (ext === 'ofx' || ext === 'qfx') return parseOfx(buf);
  if (ext === 'csv' || ext === 'txt') return looksLikeOfx(decodeOfx(buf)) ? parseOfx(buf) : parseCsv(buf);
  if (looksLikeOfx(decodeOfx(buf))) return parseOfx(buf);
  throw new StatementParseError('unsupported_format', `formato não suportado: ${ext ?? 'sem extensão'}`);
}

/**
 * Hash de dedupe para lançamentos sem identificador do banco: data + valor + descrição normalizada +
 * ordem da ocorrência no arquivo (duas compras iguais no mesmo dia continuam sendo duas).
 */
export function importHash(date: string, amountCents: number, norm: string, occurrence: number): string {
  return createHash('sha256').update(`${date}|${amountCents}|${norm}|${occurrence}`).digest('hex').slice(0, 32);
}

interface Row {
  kind: EntryKind;
  date: string;
  amountCents: number;
  description: string;
  norm: string;
  externalId: string | null;
  importHash: string;
}

export function createImporter(deps: ImporterDeps) {
  return {
    async importStatement(u: User, buf: Buffer, filename: string): Promise<ImportResult> {
      const parsed = parseStatement(buf, filename);
      const nonZero = parsed.transactions.filter((t) => t.amountCents !== 0);
      if (parsed.transactions.length === 0) throw new StatementParseError('no_transactions', 'nenhum lançamento no arquivo');
      if (nonZero.length > MAX_TRANSACTIONS) throw new StatementTooLargeError();
      let skipped = parsed.transactions.length - nonZero.length;

      const occurrences = new Map<string, number>();
      const rows: Row[] = nonZero.map((t) => {
        const norm = normDesc(t.description);
        const base = `${t.date}|${t.amountCents}|${norm}`;
        const n = occurrences.get(base) ?? 0;
        occurrences.set(base, n + 1);
        return {
          kind: t.amountCents < 0 ? 'EXPENSE' : 'INCOME',
          date: t.date,
          amountCents: Math.abs(t.amountCents),
          description: cleanDesc(t.description),
          norm,
          externalId: t.externalId ?? null,
          importHash: importHash(t.date, t.amountCents, norm, n),
        };
      });

      // Dedupe contra o que já existe (inclusive excluídos: o usuário apagou, não reimporta).
      const existing = await findExisting(deps.db, u.id, rows);
      const fresh = rows.filter((r) => !existing.has(`id:${r.externalId}`) && !existing.has(`h:${r.importHash}`));
      skipped += rows.length - fresh.length;
      if (fresh.length === 0) return { inserted: 0, skipped };

      const categories = await categorizeWithCache(
        u.id,
        fresh.map((r) => ({ kind: r.kind, normDesc: r.norm, description: r.description })),
        { db: deps.db, categorizer: deps.categorizer, log: deps.log },
      );

      const zone = DateTime.local().setZone(u.timezone).isValid ? u.timezone : DEFAULT_TZ;
      const expenses = [];
      const incomes = [];
      for (const r of fresh) {
        const category = categories.get(`${r.kind}|${r.norm}`) ?? 'OUTROS';
        if (category === IGNORE) {
          skipped++;
          continue;
        }
        // Extrato só tem o dia: meio-dia local evita escorregar de dia ao converter para UTC.
        const at = DateTime.fromISO(r.date, { zone }).set({ hour: 12 }).toJSDate();
        const common = {
          userId: u.id,
          amountCents: r.amountCents,
          description: r.description,
          source: 'STATEMENT' as const,
          externalId: r.externalId,
          importHash: r.importHash,
        };
        if (r.kind === 'EXPENSE') expenses.push({ ...common, category: category as ExpenseCategory, paidAt: at });
        else incomes.push({ ...common, category: category as IncomeCategory, receivedAt: at });
      }

      // skipDuplicates cobre corrida entre duas importações simultâneas (uniques no banco).
      const [e, i] = await Promise.all([
        expenses.length ? deps.db.expense.createMany({ data: expenses, skipDuplicates: true }) : { count: 0 },
        incomes.length ? deps.db.income.createMany({ data: incomes, skipDuplicates: true }) : { count: 0 },
      ]);
      const inserted = e.count + i.count;
      skipped += expenses.length + incomes.length - inserted;
      return { inserted, skipped };
    },
  };
}

async function findExisting(db: ImportDb, userId: string, rows: Row[]): Promise<Set<string>> {
  const ids = [...new Set(rows.flatMap((r) => (r.externalId ? [r.externalId] : [])))];
  const hashes = [...new Set(rows.map((r) => r.importHash))];
  const select = { externalId: true, importHash: true } as const;
  const found = await Promise.all([
    ids.length ? db.expense.findMany({ where: { userId, externalId: { in: ids } }, select }) : [],
    ids.length ? db.income.findMany({ where: { userId, externalId: { in: ids } }, select }) : [],
    db.expense.findMany({ where: { userId, importHash: { in: hashes } }, select }),
    db.income.findMany({ where: { userId, importHash: { in: hashes } }, select }),
  ]);
  const out = new Set<string>();
  for (const list of found) {
    for (const r of list) {
      if (r.externalId) out.add(`id:${r.externalId}`);
      if (r.importHash) out.add(`h:${r.importHash}`);
    }
  }
  return out;
}
