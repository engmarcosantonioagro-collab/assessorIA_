const formatter = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });

/** Formata centavos como BRL: brl(12345) → "R$ 123,45". Única forma de exibir dinheiro. */
export function brl(cents: number): string {
  if (!Number.isInteger(cents)) throw new Error('brl() espera centavos inteiros');
  // Intl usa espaço não separável; normalizamos para espaço comum (melhor no WhatsApp e em testes).
  return formatter.format(cents / 100).replace(/ /g, ' ');
}
