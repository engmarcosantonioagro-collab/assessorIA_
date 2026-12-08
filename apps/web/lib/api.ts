export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Chama a API do painel (/web/*, mesma origem via proxy do Next). */
export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`/web${path}`, {
    method: init.method ?? 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: init.body !== undefined ? { 'content-type': 'application/json' } : {},
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new ApiError(res.status, data.error ?? 'Algo deu errado. Tente de novo.');
  return data as T;
}

export interface Me {
  name: string | null;
  timezone: string;
  plan: string;
  hasAccess: boolean;
  today: string;
  /** Membros da família (null = usa sozinho). */
  family: { name: string | null; isOwner: boolean; isMe: boolean }[] | null;
}

export interface Goal {
  id: string;
  category: string | null;
  limitCents: number;
  spentCents: number;
  pct: number;
  atRisk: boolean;
  exceeded: boolean;
}

export interface Summary {
  month: string;
  expenseCents: number;
  incomeCents: number;
  balanceCents: number;
  previousExpenseCents: number;
  expensesByCategory: { category: string; cents: number }[];
  incomesByCategory: { category: string; cents: number }[];
  goals: Goal[];
}

export interface Entry {
  id: string;
  kind: 'expense' | 'income';
  amountCents: number;
  category: string;
  description: string;
  date: string;
  source: string;
  private: boolean;
  /** Só quem registrou pode editar. */
  mine: boolean;
  memberName: string | null;
}
