'use client';

import { Suspense, useCallback, useEffect, useState, type FormEvent } from 'react';
import { AppShell, useShell } from '../../components/AppShell';
import { GoalProgress } from '../../components/GoalCard';
import { api, type Goal } from '../../lib/api';
import { centsToInput, EXPENSE_LABELS, parseCents } from '../../lib/format';

const TOTAL = '__TOTAL__';

function GoalForm({ goals, initial, onDone }: { goals: Goal[]; initial?: Goal; onDone: () => void }) {
  const used = new Set(goals.filter((g) => g.id !== initial?.id).map((g) => g.category ?? TOTAL));
  const options = [[TOTAL, 'Total do mês'], ...Object.entries(EXPENSE_LABELS)].filter(([k]) => !used.has(k!));
  const [category, setCategory] = useState(initial ? (initial.category ?? TOTAL) : (options[0]?.[0] ?? TOTAL));
  const [amount, setAmount] = useState(initial ? centsToInput(initial.limitCents) : '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const monthlyLimitCents = parseCents(amount);
    if (monthlyLimitCents === null) return setError('Valor inválido. Use, por exemplo, 500 ou 450,00.');
    setBusy(true);
    try {
      await api('/goals', { method: 'PUT', body: { category: category === TOTAL ? null : category, monthlyLimitCents } });
      onDone();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <form className="card form" onSubmit={submit}>
      <div className="card-title">{initial ? 'Editar meta' : 'Nova meta mensal'}</div>
      <label>
        Categoria
        <select value={category} onChange={(e) => setCategory(e.target.value)} disabled={!!initial}>
          {(initial ? [[initial.category ?? TOTAL, initial.category ? EXPENSE_LABELS[initial.category] : 'Total do mês']] : options).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
      </label>
      <label>
        Limite por mês (R$)
        <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="500,00" required autoComplete="off" />
      </label>
      {error && <p className="alert">{error}</p>}
      <div className="sheet-actions">
        <span className="spacer" />
        <button type="button" className="secondary" onClick={onDone} disabled={busy}>
          Cancelar
        </button>
        <button type="submit" className="primary" disabled={busy}>
          Salvar
        </button>
      </div>
    </form>
  );
}

function Goals() {
  const { month, me } = useShell();
  const [goals, setGoals] = useState<Goal[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<'list' | 'new' | Goal>('list');

  const load = useCallback(() => {
    api<{ goals: Goal[] }>(`/goals?month=${month}`).then((r) => setGoals(r.goals), (e: Error) => setError(e.message));
  }, [month]);
  useEffect(load, [load]);

  async function remove(g: Goal) {
    if (!window.confirm('Excluir esta meta?')) return;
    try {
      await api(`/goals/${g.id}`, { method: 'DELETE' });
      load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  if (!goals) return error ? <p className="alert">{error}</p> : <p className="muted">Carregando…</p>;
  const done = () => {
    setMode('list');
    load();
  };

  return (
    <>
      <p className="muted small">
        Limites de gasto por mês. Avisamos no resumo de domingo quando uma meta estiver em risco.
        {me.family && ' As metas são da família: somam os gastos de todos os membros, menos os privados.'}
      </p>
      {error && <p className="alert">{error}</p>}
      {mode === 'new' && <GoalForm goals={goals} onDone={done} />}
      {typeof mode === 'object' && <GoalForm goals={goals} initial={mode} onDone={done} />}
      {mode === 'list' && (
        <button type="button" className="primary block" onClick={() => setMode('new')} disabled={goals.length >= Object.keys(EXPENSE_LABELS).length + 1}>
          + Nova meta
        </button>
      )}
      {goals.length === 0 && mode === 'list' && <p className="card empty muted">Você ainda não tem metas.</p>}
      {goals.length > 0 && (
        <section className="card">
          {goals.map((g) => (
            <div key={g.id} className="goal-item">
              <GoalProgress g={g} />
              <div className="goal-actions">
                <button type="button" className="link" onClick={() => setMode(g)}>
                  Editar
                </button>
                <button type="button" className="link danger-text" onClick={() => remove(g)}>
                  Excluir
                </button>
              </div>
            </div>
          ))}
        </section>
      )}
    </>
  );
}

export default function Page() {
  return (
    <Suspense>
      <AppShell>
        <Goals />
      </AppShell>
    </Suspense>
  );
}
