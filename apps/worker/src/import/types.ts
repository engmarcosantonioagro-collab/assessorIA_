/** Transação lida de um extrato. */
export interface ParsedTransaction {
  /** Data no formato AAAA-MM-DD, como o banco informa (dia local). */
  date: string;
  /** Centavos com sinal: negativo = saída (gasto), positivo = entrada (receita). */
  amountCents: number;
  description: string;
  /** Identificador estável do banco (FITID do OFX, "Identificador" do Nubank), já com namespace. */
  externalId?: string;
}

export type StatementSource = 'ofx' | 'nubank-cartao' | 'nubank-conta' | 'inter' | 'generico';

export interface ParsedStatement {
  source: StatementSource;
  transactions: ParsedTransaction[];
}

export class StatementParseError extends Error {
  constructor(
    public readonly code: 'unsupported_format' | 'no_transactions',
    message: string,
  ) {
    super(message);
    this.name = 'StatementParseError';
  }
}
