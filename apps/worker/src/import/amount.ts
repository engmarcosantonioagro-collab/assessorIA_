/** Separador decimal de um arquivo. `auto`: decide célula a célula (ambíguo → vírgula, padrão BR). */
export type DecimalSep = ',' | '.' | 'auto';

/**
 * Converte um valor como aparece em extratos para centavos (inteiro, com sinal), sem passar por float.
 * Aceita "1.234,56", "-52,30", "52.3", "R$ 1.000", "(12,00)", "12,00-", "1,234.56".
 * Retorna null se não for um número.
 */
export function parseAmountCents(raw: string, decimal: DecimalSep = 'auto'): number | null {
  let s = raw.replace(/[\s ]/g, '').replace(/^R\$/i, '').replace(/R\$/i, '');
  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1);
  }
  if (s.startsWith('-')) {
    negative = !negative;
    s = s.slice(1);
  } else if (s.startsWith('+')) {
    s = s.slice(1);
  } else if (s.endsWith('-')) {
    negative = !negative;
    s = s.slice(0, -1);
  }
  if (!/^[\d.,]+$/.test(s) || !/\d/.test(s)) return null;

  const sep = decimalSeparatorOf(s, decimal);
  let intPart = s;
  let frac = '';
  if (sep) {
    const at = s.lastIndexOf(sep);
    intPart = s.slice(0, at);
    frac = s.slice(at + 1);
  }
  intPart = intPart.replace(/[.,]/g, '');
  if (!/^\d*$/.test(frac)) return null;
  if (!intPart && !frac) return null;

  // Arredonda meio-para-cima a partir da 3ª casa, em aritmética inteira.
  const padded = (frac + '000').slice(0, 3);
  let cents = Number(intPart || '0') * 100 + Number(padded.slice(0, 2));
  if (Number(padded[2]) >= 5) cents += 1;
  if (!Number.isSafeInteger(cents)) return null;
  return negative && cents !== 0 ? -cents : cents;
}

function decimalSeparatorOf(s: string, hint: DecimalSep): ',' | '.' | null {
  const lastComma = s.lastIndexOf(',');
  const lastDot = s.lastIndexOf('.');
  if (lastComma === -1 && lastDot === -1) return null;
  // Os dois presentes: o último é o decimal.
  if (lastComma !== -1 && lastDot !== -1) return lastComma > lastDot ? ',' : '.';
  const sep = lastComma !== -1 ? ',' : '.';
  const groups = s.split(sep);
  // Separador repetido ("1.234.567") só pode ser de milhar.
  if (groups.length > 2) return null;
  if (sep === (hint === 'auto' ? ',' : hint)) return sep;
  // Separador diferente do decimal esperado: é milhar se tiver cara de milhar ("1.234").
  return /^\d{1,3}$/.test(groups[0]!) && /^\d{3}$/.test(groups[1]!) ? null : sep;
}

/** Descobre o separador decimal predominante numa amostra de valores do mesmo arquivo. */
export function detectDecimal(samples: string[]): ',' | '.' {
  let comma = 0;
  let dot = 0;
  for (const raw of samples) {
    const s = raw.replace(/[^\d.,]/g, '');
    const m = /[.,](\d+)$/.exec(s);
    if (!m) continue;
    const sep = s[s.length - m[1]!.length - 1];
    // "1.234" é ambíguo (milhar ou decimal com 3 casas): não conta.
    if (m[1]!.length === 3 && !/[.,].*[.,]/.test(s)) continue;
    if (sep === ',') comma++;
    else dot++;
  }
  return dot > comma ? '.' : ',';
}
