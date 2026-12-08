import { detectDecimal, parseAmountCents } from './amount.js';
import { parseStatementDate } from './dates.js';
import { StatementParseError, type ParsedStatement, type ParsedTransaction, type StatementSource } from './types.js';

/** UTF-8 (com ou sem BOM); se não for UTF-8 válido, latin1 (exportações antigas do Excel). */
export function decodeCsv(buf: Buffer): string {
  let text = buf.toString('utf8');
  if (text.includes('�')) text = buf.toString('latin1');
  return text.replace(/^﻿/, '');
}

/** Divide o CSV em linhas e campos, respeitando aspas ("a;""b"";c" e quebras de linha dentro de aspas). */
export function splitCsv(text: string, delim: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
    } else if (ch === '"' && cell.trim() === '') {
      quoted = true;
      cell = '';
    } else if (ch === delim) {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell.trim());
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) {
    row.push(cell.trim());
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c !== ''));
}

/** Delimitador: o que mais aparece fora de aspas nas primeiras linhas (empate: ; → tab → ,). */
export function detectDelimiter(text: string): string {
  const sample = text.split(/\r?\n/).slice(0, 30).join('\n');
  let best = ';';
  let bestCount = -1;
  for (const d of [';', '\t', ',']) {
    const count = splitCsv(sample, d).reduce((n, r) => n + (r.length >= 3 ? 1 : 0), 0);
    if (count > bestCount) {
      best = d;
      bestCount = count;
    }
  }
  return best;
}

const norm = (h: string) =>
  h
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

interface Columns {
  date: number;
  amount?: number;
  credit?: number;
  debit?: number;
  desc: number[];
  id?: number;
}

const DESC_HEADERS = ['descricao', 'historico', 'title', 'titulo', 'description', 'estabelecimento', 'lancamento', 'memo', 'detalhes', 'detalhe', 'complemento'];

/** Mapeia o cabeçalho para colunas. Precisa de data, descrição e valor (ou crédito/débito). */
function mapHeader(header: string[]): Columns | null {
  const h = header.map(norm);
  const find = (pred: (c: string) => boolean) => {
    const i = h.findIndex(pred);
    return i === -1 ? undefined : i;
  };
  const date = find((c) => c === 'date' || c === 'dt' || c.startsWith('data'));
  const amount = find((c) => c === 'amount' || c === 'quantia' || (c.startsWith('valor') && !c.includes('saldo')));
  const credit = find((c) => c.startsWith('credito') || c === 'entrada' || c === 'entradas');
  const debit = find((c) => c.startsWith('debito') || c === 'saida' || c === 'saidas');
  const desc = h.flatMap((c, i) => (DESC_HEADERS.some((d) => c === d || c.startsWith(`${d} `)) && !c.startsWith('data') ? [i] : []));
  const id = find((c) => c === 'identificador' || c === 'id' || c === 'fitid' || c === 'id transacao');
  if (date === undefined || desc.length === 0) return null;
  if (amount === undefined && (credit === undefined || debit === undefined)) return null;
  return { date, amount, credit, debit, desc, id };
}

function detectSource(header: string[], delim: string): StatementSource {
  const h = header.map(norm).join('|');
  if (h === 'date|title|amount') return 'nubank-cartao';
  if (h === 'data|valor|identificador|descricao') return 'nubank-conta';
  if (delim === ';' && h.startsWith('data lancamento|historico|descricao|valor')) return 'inter';
  return 'generico';
}

/**
 * CSV de extrato: Nubank (cartão e conta), Inter e genérico (cabeçalho com data, descrição e valor
 * ou crédito/débito). Vírgula ou ponto decimal (detectado no arquivo), datas dd/mm/aaaa, dd/mm/aa
 * ou aaaa-mm-dd. Linhas que não são transações (saldo, totais, preâmbulo) são ignoradas.
 */
export function parseCsv(buf: Buffer): ParsedStatement {
  const text = decodeCsv(buf);
  const delim = detectDelimiter(text);
  const rows = splitCsv(text, delim);

  const headerAt = rows.findIndex((r) => mapHeader(r) !== null);
  if (headerAt === -1) throw new StatementParseError('unsupported_format', 'CSV sem cabeçalho reconhecível');
  const header = rows[headerAt]!;
  const cols = mapHeader(header)!;
  const source = detectSource(header, delim);
  const body = rows.slice(headerAt + 1);

  const amountCells = body.flatMap((r) => [cols.amount, cols.credit, cols.debit].map((i) => (i === undefined ? '' : (r[i] ?? ''))));
  const decimal = detectDecimal(amountCells.filter(Boolean));

  const transactions: ParsedTransaction[] = [];
  const seen = new Set<string>();
  for (const r of body) {
    const date = parseStatementDate(r[cols.date] ?? '');
    if (!date) continue;

    let amountCents: number | null;
    if (cols.amount !== undefined && (r[cols.amount] ?? '') !== '') {
      amountCents = parseAmountCents(r[cols.amount]!, decimal);
    } else {
      const credit = cols.credit !== undefined && r[cols.credit] ? parseAmountCents(r[cols.credit]!, decimal) : 0;
      const debit = cols.debit !== undefined && r[cols.debit] ? parseAmountCents(r[cols.debit]!, decimal) : 0;
      amountCents = credit === null || debit === null ? null : Math.abs(credit) - Math.abs(debit);
    }
    if (amountCents === null) continue;
    // Fatura do Nubank: compra vem positiva, pagamento/estorno negativo.
    if (source === 'nubank-cartao') amountCents = -amountCents;

    const description = cols.desc
      .map((i) => r[i] ?? '')
      .filter((v, i, a) => v && a.indexOf(v) === i)
      .join(' - ');

    const rawId = cols.id !== undefined ? r[cols.id] : undefined;
    let externalId: string | undefined;
    if (rawId) {
      const id = `${source === 'generico' ? 'csv' : source}:${rawId}`;
      if (!seen.has(id)) {
        seen.add(id);
        externalId = id;
      }
    }
    transactions.push({ date, amountCents, description, ...(externalId ? { externalId } : {}) });
  }
  return { source, transactions };
}
