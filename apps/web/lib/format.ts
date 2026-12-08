const BRL = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });

/** Centavos → "R$ 1.234,56". Único formatador de dinheiro do painel. */
export function brl(cents: number): string {
  return BRL.format(cents / 100).replace(/ /g, ' ');
}

/** Valor digitado ("52,30", "1.234,56", "R$ 18", "52.3") → centavos, sem float. null se inválido. */
export function parseCents(raw: string): number | null {
  const s = raw.replace(/[\s ]/g, '').replace(/^R\$/i, '');
  if (!/^\d[\d.,]*$/.test(s)) return null;
  let int = s;
  let frac = '';
  if (s.includes(',')) {
    const parts = s.split(',');
    if (parts.length !== 2) return null;
    [int, frac] = [parts[0]!.replace(/\./g, ''), parts[1]!];
  } else if (s.includes('.')) {
    if (/^\d{1,3}(\.\d{3})+$/.test(s)) int = s.replace(/\./g, '');
    else {
      const parts = s.split('.');
      if (parts.length !== 2) return null;
      [int, frac] = [parts[0]!, parts[1]!];
    }
  }
  if (!/^\d+$/.test(int) || !/^\d{0,2}$/.test(frac)) return null;
  const cents = Number(int) * 100 + Number(frac.padEnd(2, '0'));
  return Number.isSafeInteger(cents) && cents > 0 ? cents : null;
}

/** Centavos → texto editável "52,30". */
export function centsToInput(cents: number): string {
  return `${Math.floor(cents / 100)},${String(cents % 100).padStart(2, '0')}`;
}

export const EXPENSE_LABELS: Record<string, string> = {
  ALIMENTACAO: 'Alimentação',
  MERCADO: 'Mercado',
  TRANSPORTE: 'Transporte',
  MORADIA: 'Moradia',
  CONTAS: 'Contas',
  SAUDE: 'Saúde',
  EDUCACAO: 'Educação',
  LAZER: 'Lazer',
  VESTUARIO: 'Vestuário',
  ASSINATURAS: 'Assinaturas',
  CUIDADOS_PESSOAIS: 'Cuidados pessoais',
  PETS: 'Pets',
  VIAGEM: 'Viagem',
  PRESENTES: 'Presentes',
  IMPOSTOS_TAXAS: 'Impostos e taxas',
  OUTROS: 'Outros',
};

export const INCOME_LABELS: Record<string, string> = {
  SALARIO: 'Salário',
  FREELA: 'Freela',
  VENDAS: 'Vendas',
  RENDIMENTOS: 'Rendimentos',
  REEMBOLSO: 'Reembolso',
  PRESENTE: 'Presente',
  OUTROS: 'Outros',
};

export function categoryLabel(kind: 'expense' | 'income', c: string | null): string {
  if (c === null) return 'Total do mês';
  return (kind === 'expense' ? EXPENSE_LABELS : INCOME_LABELS)[c] ?? c;
}

const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];

export function monthLabel(month: string): string {
  const [y, m] = month.split('-').map(Number);
  const name = MONTHS[(m ?? 1) - 1]!;
  return `${name[0]!.toUpperCase()}${name.slice(1)} de ${y}`;
}

export function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split('-').map(Number);
  const total = (y ?? 2000) * 12 + (m ?? 1) - 1 + delta;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}`;
}

/** "2026-12-05" → "sex., 05/12". Data só de calendário: sem fuso envolvido. */
export function dayLabel(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  const wd = ['dom.', 'seg.', 'ter.', 'qua.', 'qui.', 'sex.', 'sáb.'][new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay()];
  return `${wd![0]!.toUpperCase()}${wd!.slice(1)}, ${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}`;
}
