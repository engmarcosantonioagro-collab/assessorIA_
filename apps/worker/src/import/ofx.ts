import { createHash } from 'node:crypto';
import { parseAmountCents } from './amount.js';
import { StatementParseError, type ParsedStatement, type ParsedTransaction } from './types.js';

/**
 * OFX 1.x (SGML, tags sem fechamento) e 2.x (XML). Bancos brasileiros quase sempre exportam
 * em latin1/cp1252 ("CHARSET:1252"); só usa UTF-8 quando o cabeçalho declara.
 */
export function decodeOfx(buf: Buffer): string {
  const head = buf.subarray(0, 600).toString('latin1');
  const utf8 = /ENCODING:\s*UTF-?8|CHARSET:\s*UTF-?8|encoding=["']utf-?8["']/i.test(head);
  return buf.toString(utf8 ? 'utf8' : 'latin1');
}

export function looksLikeOfx(text: string): boolean {
  return /OFXHEADER|<OFX>/i.test(text.slice(0, 2000));
}

function field(block: string, tag: string): string | undefined {
  const m = new RegExp(`<${tag}>([^<\\r\\n]*)`, 'i').exec(block);
  const v = m?.[1]?.trim();
  return v ? decodeEntities(v) : undefined;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&amp;/gi, '&');
}

/** Namespace do FITID: o mesmo número pode se repetir entre contas/bancos diferentes. */
function accountKey(text: string): string {
  const bank = field(text, 'BANKID') ?? field(text, 'ORG') ?? '';
  const acct = field(text, 'ACCTID') ?? '';
  // Só um hash curto: o número da conta não fica gravado.
  return createHash('sha256').update(`${bank}|${acct}`).digest('hex').slice(0, 12);
}

export function parseOfx(buf: Buffer): ParsedStatement {
  const text = decodeOfx(buf);
  if (!looksLikeOfx(text)) throw new StatementParseError('unsupported_format', 'arquivo não é OFX');

  const key = accountKey(text);
  const blocks = text.split(/<STMTTRN>/i).slice(1).map((b) => b.split(/<\/STMTTRN>/i)[0]!);
  const seen = new Set<string>();
  const transactions: ParsedTransaction[] = [];

  for (const block of blocks) {
    const posted = field(block, 'DTPOSTED');
    const amount = field(block, 'TRNAMT');
    if (!posted || !amount || !/^\d{8}/.test(posted)) continue;
    const date = `${posted.slice(0, 4)}-${posted.slice(4, 6)}-${posted.slice(6, 8)}`;
    // Em OFX o ponto é o decimal padrão, mas há bancos que usam vírgula.
    const amountCents = parseAmountCents(amount, amount.includes(',') && !amount.includes('.') ? ',' : '.');
    if (amountCents === null) continue;

    const memo = field(block, 'MEMO');
    const name = field(block, 'NAME');
    const description = [name, memo].filter((v, i, a) => v && a.indexOf(v) === i).join(' - ') || field(block, 'TRNTYPE') || '';

    const fitid = field(block, 'FITID');
    let externalId: string | undefined;
    if (fitid) {
      const id = `ofx:${key}:${fitid}`;
      // Alguns bancos repetem FITID dentro do arquivo: a repetição cai no dedupe por hash.
      if (!seen.has(id)) {
        seen.add(id);
        externalId = id;
      }
    }
    transactions.push({ date, amountCents, description, ...(externalId ? { externalId } : {}) });
  }

  if (blocks.length === 0) throw new StatementParseError('no_transactions', 'OFX sem transações');
  return { source: 'ofx', transactions };
}
