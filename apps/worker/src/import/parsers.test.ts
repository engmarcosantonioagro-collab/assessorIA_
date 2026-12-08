import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { detectDecimal, parseAmountCents } from './amount.js';
import { detectDelimiter, parseCsv, splitCsv } from './csv.js';
import { parseStatementDate } from './dates.js';
import { parseStatement } from './index.js';
import { cleanDesc, normDesc } from './normalize.js';
import { parseOfx } from './ofx.js';
import { StatementParseError } from './types.js';

const fixture = (name: string) => readFileSync(new URL(`../../test/fixtures/${name}`, import.meta.url));

describe('parseAmountCents', () => {
  it.each([
    ['1.234,56', 123456],
    ['-52,30', -5230],
    ['52.3', 5230],
    ['R$ 1.000', 100000],
    ['R$ -18,00', -1800],
    ['(12,00)', -1200],
    ['12,00-', -1200],
    ['1,234.56', 123456],
    ['0,005', 1],
    ['1.234.567', 123456700],
    ['+7', 700],
  ])('%s → %i', (raw, cents) => expect(parseAmountCents(raw)).toBe(cents));

  it('respeita o decimal do arquivo em casos ambíguos', () => {
    expect(parseAmountCents('1.234', ',')).toBe(123400);
    expect(parseAmountCents('1,234', '.')).toBe(123400);
    expect(parseAmountCents('52.30', ',')).toBe(5230);
  });

  it.each(['', 'abc', 'R$', '-', '1,2,3x'])('"%s" não é valor', (raw) => expect(parseAmountCents(raw)).toBeNull());

  it('detecta o decimal predominante', () => {
    expect(detectDecimal(['-52,30', '1.234,56', '10'])).toBe(',');
    expect(detectDecimal(['18.50', '-1500.00'])).toBe('.');
    expect(detectDecimal(['1.000'])).toBe(',');
  });
});

describe('parseStatementDate', () => {
  it.each([
    ['05/11/2026', '2026-11-05'],
    ['5/1/26', '2026-01-05'],
    ['2026-11-05', '2026-11-05'],
    ['2026-11-05T10:00:00', '2026-11-05'],
    ['05.11.2026', '2026-11-05'],
  ])('%s → %s', (raw, iso) => expect(parseStatementDate(raw)).toBe(iso));

  it.each(['31/02/2026', 'Total', '', '2026/11/05x'])('"%s" é inválida', (raw) => expect(parseStatementDate(raw)).toBeNull());
});

describe('normDesc', () => {
  it('remove acentos, códigos, datas, parcelas e letras soltas', () => {
    expect(normDesc('PAG*Padaria São João 12/03')).toBe('pag padaria sao joao');
    expect(normDesc('Mercado Bom Dia - Parcela 2/3')).toBe('mercado bom dia parcela');
    expect(normDesc('UBER *TRIP HELP.UBER.COM')).toBe('uber trip help uber com');
    expect(normDesc('Uber *Trip')).toBe(normDesc('UBER * TRIP'));
    expect(normDesc('123 456')).toBe('');
  });

  it('limita o tamanho', () => {
    expect(normDesc('palavra '.repeat(20)).length).toBeLessThanOrEqual(60);
  });

  it('cleanDesc colapsa espaços e tem fallback', () => {
    expect(cleanDesc('  Compra\t no   débito\n')).toBe('Compra no débito');
    expect(cleanDesc('   ')).toBe('Lançamento do extrato');
    expect(cleanDesc('x'.repeat(200))).toHaveLength(120);
  });
});

describe('parseOfx', () => {
  it('lê OFX SGML em latin1 com FITID, acentos e entidades', () => {
    const { source, transactions } = parseOfx(fixture('banco-latin1.ofx'));
    expect(source).toBe('ofx');
    expect(transactions).toHaveLength(5);
    expect(transactions[0]).toMatchObject({ date: '2026-11-02', amountCents: -4580, description: 'Padaria São José' });
    expect(transactions[0]!.externalId).toMatch(/^ofx:[0-9a-f]{12}:202611020001$/);
    expect(transactions[1]).toMatchObject({ amountCents: -123456, description: 'Pagamento Condomínio Edifício Ipê' });
    expect(transactions[2]).toMatchObject({ amountCents: 320000, description: 'Salário - Crédito de salário' });
    expect(transactions[4]!.description).toBe('Açougue & Cia');
  });

  it('não grava o número da conta no identificador', () => {
    const { transactions } = parseOfx(fixture('banco-latin1.ofx'));
    expect(transactions.every((t) => !t.externalId!.includes('99999'))).toBe(true);
  });

  it('usa UTF-8 quando o cabeçalho declara', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?><?OFX OFXHEADER="200"?><OFX><BANKACCTFROM><BANKID>1<ACCTID>2</BANKACCTFROM>
<STMTTRN><TRNTYPE>DEBIT</TRNTYPE><DTPOSTED>20261101</DTPOSTED><TRNAMT>-10,50</TRNAMT><FITID>A1</FITID><MEMO>Café Açaí</MEMO></STMTTRN></OFX>`;
    const { transactions } = parseOfx(Buffer.from(xml, 'utf8'));
    expect(transactions).toEqual([{ date: '2026-11-01', amountCents: -1050, description: 'Café Açaí', externalId: expect.stringMatching(/:A1$/) }]);
  });

  it('FITID repetido no arquivo: só o primeiro leva o identificador', () => {
    const t = '<STMTTRN><DTPOSTED>20261101<TRNAMT>-1.00<FITID>X<MEMO>a\n';
    const { transactions } = parseOfx(Buffer.from(`OFXHEADER:100\n<OFX>${t}${t}</OFX>`));
    expect(transactions.map((x) => x.externalId === undefined)).toEqual([false, true]);
  });

  it('rejeita o que não é OFX', () => {
    expect(() => parseOfx(Buffer.from('a;b;c'))).toThrow(StatementParseError);
  });
});

describe('parseCsv', () => {
  it('Nubank cartão: compra positiva vira saída; pagamento vira entrada; aspas', () => {
    const { source, transactions } = parseCsv(fixture('nubank-cartao.csv'));
    expect(source).toBe('nubank-cartao');
    expect(transactions).toHaveLength(7);
    expect(transactions[0]).toEqual({ date: '2026-11-03', amountCents: -1850, description: 'Padaria Pao Quente' });
    expect(transactions[5]).toMatchObject({ amountCents: 150000, description: 'Pagamento recebido' });
    expect(transactions[6]).toMatchObject({ amountCents: -8735, description: 'Restaurante Sabor, Cia' });
  });

  it('Nubank conta: dd/mm/aaaa, ponto decimal e Identificador como externalId', () => {
    const { source, transactions } = parseCsv(fixture('nubank-conta.csv'));
    expect(source).toBe('nubank-conta');
    expect(transactions).toHaveLength(5);
    expect(transactions[0]).toMatchObject({ date: '2026-11-01', amountCents: 450000 });
    expect(transactions[2]).toEqual({
      date: '2026-11-03',
      amountCents: -8990,
      description: 'Compra no débito - FARMACIA SAUDE',
      externalId: 'nubank-conta:6a1f0c2e-0000-4000-8000-000000000003',
    });
  });

  it('Inter: latin1, preâmbulo, ";" e vírgula decimal; junta histórico e descrição', () => {
    const { source, transactions } = parseCsv(fixture('inter-conta.csv'));
    expect(source).toBe('inter');
    expect(transactions).toEqual([
      { date: '2026-11-05', amountCents: 125000, description: 'Pix recebido - Cliente Exemplo' },
      { date: '2026-11-06', amountCents: -21045, description: 'Compra no debito - Posto Estrada Real' },
      { date: '2026-11-07', amountCents: -18990, description: 'Pagamento efetuado - Conta de Luz Energia' },
      { date: '2026-11-08', amountCents: -9900, description: 'Pix enviado - Academia Corpo Ativo' },
    ]);
  });

  it('genérico: colunas de crédito/débito, dd/mm/aa e linha de total ignorada', () => {
    const { source, transactions } = parseCsv(fixture('generico.csv'));
    expect(source).toBe('generico');
    expect(transactions).toEqual([
      { date: '2026-11-10', amountCents: 500000, description: 'SALARIO EMPRESA X' },
      { date: '2026-11-11', amountCents: -180000, description: 'ALUGUEL APTO' },
      { date: '2026-11-12', amountCents: -34567, description: 'SUPERMERCADO CENTRAL' },
    ]);
  });

  it('genérico com tab, BOM e data ISO', () => {
    const csv = '﻿data\tvalor\tdescricao\n2026-11-01\t-1.234,50\tLoja A\n';
    expect(parseCsv(Buffer.from(csv)).transactions).toEqual([{ date: '2026-11-01', amountCents: -123450, description: 'Loja A' }]);
  });

  it('sem cabeçalho reconhecível: erro de formato', () => {
    expect(() => parseCsv(Buffer.from('foo,bar\n1,2\n'))).toThrow(StatementParseError);
  });

  it('splitCsv e detectDelimiter', () => {
    expect(splitCsv('a;"b;""c""";d\r\n\r\n1;2;3', ';')).toEqual([['a', 'b;"c"', 'd'], ['1', '2', '3']]);
    expect(detectDelimiter('a,b,c\n1,2,3')).toBe(',');
    expect(detectDelimiter('a;b;c\n1,5;2,5;3')).toBe(';');
  });
});

describe('parseStatement', () => {
  it('escolhe pelo nome do arquivo ou pelo conteúdo', () => {
    expect(parseStatement(fixture('banco-latin1.ofx'), 'extrato.OFX').source).toBe('ofx');
    expect(parseStatement(fixture('banco-latin1.ofx'), 'extrato.txt').source).toBe('ofx');
    expect(parseStatement(fixture('nubank-conta.csv'), 'NU_2026.csv').source).toBe('nubank-conta');
    expect(() => parseStatement(Buffer.from('%PDF-1.7'), 'extrato.pdf')).toThrow(StatementParseError);
  });
});

describe('bordas dos parsers', () => {
  const ofx = (...blocks: string[]) =>
    Buffer.from(`OFXHEADER:100\nCHARSET:UTF-8\n<OFX><BANKACCTFROM><BANKID>001<ACCTID>123\n<BANKTRANLIST>\n${blocks.map((b) => `<STMTTRN>\n${b}\n</STMTTRN>`).join('\n')}</BANKTRANLIST></OFX>`);

  it('OFX: pula blocos sem data/valor ou com data/valor inválidos', () => {
    const { transactions } = parseOfx(
      ofx(
        '<TRNAMT>-10.00<NAME>sem data',
        '<DTPOSTED>20261101<NAME>sem valor',
        '<DTPOSTED>ontem<TRNAMT>-1.00<NAME>data ruim',
        '<DTPOSTED>20261101<TRNAMT>abc<NAME>valor ruim',
        '<DTPOSTED>20261102120000[-3:BRT]<TRNAMT>-12,34<NAME>Padaria',
      ),
    );
    expect(transactions).toEqual([{ date: '2026-11-02', amountCents: -1234, description: 'Padaria' }]);
  });

  it('OFX: descrição cai no TRNTYPE, NAME = MEMO não repete, entidades decodificadas, FITID repetido sem externalId', () => {
    const { transactions } = parseOfx(
      ofx(
        '<DTPOSTED>20261101<TRNAMT>5.00<TRNTYPE>CREDIT<FITID>A1',
        '<DTPOSTED>20261101<TRNAMT>-5.00<NAME>Loja &amp; Cia<MEMO>Loja &amp; Cia<FITID>A1',
        '<DTPOSTED>20261101<TRNAMT>-1.00',
      ),
    );
    expect(transactions[0]).toMatchObject({ description: 'CREDIT', externalId: expect.stringMatching(/^ofx:[0-9a-f]{12}:A1$/) });
    expect(transactions[1]).toEqual({ date: '2026-11-01', amountCents: -500, description: 'Loja & Cia' });
    expect(transactions[2]!.description).toBe('');
    expect(JSON.stringify(transactions)).not.toContain('123'); // conta não vaza no externalId
  });

  it('OFX sem nenhum STMTTRN → no_transactions', () => {
    expect(() => parseOfx(ofx())).toThrow(expect.objectContaining({ code: 'no_transactions' }));
  });

  it('valores: só separador, fração sem inteiro, arredondamento na 3ª casa e estouro', () => {
    expect(parseAmountCents(',', ',')).toBeNull();
    expect(parseAmountCents(',5', ',')).toBe(50);
    expect(parseAmountCents('1,005', ',')).toBe(101);
    expect(parseAmountCents('1,004', ',')).toBe(100);
    expect(parseAmountCents('-0,00', ',')).toBe(0);
    expect(parseAmountCents('99999999999999999999', ',')).toBeNull();
  });

  it('CSV genérico: crédito/débito com valor inválido é pulado; identificador repetido não duplica externalId', () => {
    const csv = [
      'data;descricao;credito;debito;id',
      '01/11/2026;Salario;5000,00;;X1',
      '02/11/2026;Mercado;;abc;X2',
      '03/11/2026;Farmacia;;45,90;X1',
      'sem data;Nada;1,00;;X3',
    ].join('\n');
    expect(parseCsv(Buffer.from(csv)).transactions).toEqual([
      { date: '2026-11-01', amountCents: 500000, description: 'Salario', externalId: 'csv:X1' },
      { date: '2026-11-03', amountCents: -4590, description: 'Farmacia' },
    ]);
  });

  it('CSV com valor vazio cai em crédito/débito; só crédito sem débito não é cabeçalho válido', () => {
    const csv = 'data,descricao,valor,entrada,saida\n01/11/2026,Pix,,10.00,\n02/11/2026,Loja,-3.50,,\n';
    expect(parseCsv(Buffer.from(csv)).transactions.map((t) => t.amountCents)).toEqual([1000, -350]);
    expect(() => parseCsv(Buffer.from('data,descricao,credito\n01/11/2026,x,1\n'))).toThrow(StatementParseError);
  });
});
