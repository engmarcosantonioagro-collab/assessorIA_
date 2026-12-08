'use client';

import { Suspense, useCallback, useEffect, useState, type FormEvent } from 'react';
import { AppShell, useShell } from '../../components/AppShell';
import { api, type Entry } from '../../lib/api';
import { brl, categoryLabel, centsToInput, dayLabel, EXPENSE_LABELS, INCOME_LABELS, parseCents } from '../../lib/format';

type Filter = 'all' | 'expense' | 'income';

function EditSheet({ entry, onClose, onSaved }: { entry: Entry; onClose: () => void; onSaved: () => void }) {
  const [amount, setAmount] = useState(centsToInput(entry.amountCents));
  const [description, setDescription] = useState(entry.description);
  const [category, setCategory] = useState(entry.category);
  const [date, setDate] = useState(entry.date);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const labels = entry.kind === 'expense' ? EXPENSE_LABELS : INCOME_LABELS;

  async function save(e: FormEvent) {
    e.preventDefault();
    const amountCents = parseCents(amount);
    if (amountCents === null) return setError('Valor inválido. Use, por exemplo, 52,30.');
    setBusy(true);
    try {
      await api(`/entries/${entry.kind}/${entry.id}`, { method: 'PATCH', body: { amountCents, description, category, date } });
      onSaved();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  async function remove() {
    if (!window.confirm(`Excluir "${entry.description}" (${brl(entry.amountCents)})?`)) return;
    setBusy(true);
    try {
      await api(`/entries/${entry.kind}/${entry.id}`, { method: 'DELETE' });
      onSaved();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <form className="sheet" onClick={(e) => e.stopPropagation()} onSubmit={save} aria-label="Editar lançamento">
        <h2>{entry.kind === 'expense' ? 'Editar gasto' : 'Editar receita'}</h2>
        <label>
          Valor (R$)
          <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} required autoComplete="off" />
        </label>
        <label>
          Descrição
          <input value={description} onChange={(e) => setDescription(e.target.value)} maxLength={120} required />
        </label>
        <label>
          Categoria
          <select value={category} onChange={(e) => setCategory(e.target.value)}>
            {Object.entries(labels).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label>
          Data
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)} required />
        </label>
        {error && <p className="alert">{error}</p>}
        <div className="sheet-actions">
          <button type="button" className="danger" onClick={remove} disabled={busy}>
            Excluir
          </button>
          <span className="spacer" />
          <button type="button" className="secondary" onClick={onClose} disabled={busy}>
            Cancelar
          </button>
          <button type="submit" className="primary" disabled={busy}>
            Salvar
          </button>
        </div>
      </form>
    </div>
  );
}

function Entries() {
  const { month } = useShell();
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [editing, setEditing] = useState<Entry | null>(null);

  const load = useCallback(() => {
    setError(null);
    api<{ entries: Entry[] }>(`/entries?month=${month}`).then((r) => setEntries(r.entries), (e: Error) => setError(e.message));
  }, [month]);

  useEffect(() => {
    setEntries(null);
    load();
  }, [load]);

  if (error) return <p className="alert">{error}</p>;
  if (!entries) return <p className="muted">Carregando…</p>;

  const shown = entries.filter((e) => filter === 'all' || e.kind === filter);
  const byDay = new Map<string, Entry[]>();
  for (const e of shown) byDay.set(e.date, [...(byDay.get(e.date) ?? []), e]);

  return (
    <>
      <div className="segmented" role="tablist" aria-label="Tipo">
        {(
          [
            ['all', 'Todos'],
            ['expense', 'Gastos'],
            ['income', 'Receitas'],
          ] as const
        ).map(([k, label]) => (
          <button key={k} type="button" role="tab" aria-selected={filter === k} className={filter === k ? 'on' : ''} onClick={() => setFilter(k)}>
            {label}
          </button>
        ))}
      </div>

      {shown.length === 0 && <p className="card empty muted">Nada por aqui neste mês.</p>}

      {[...byDay.entries()].map(([day, list]) => (
        <section key={day} className="day">
          <h3 className="day-title">{dayLabel(day)}</h3>
          <ul className="card list">
            {list.map((e) => (
              <li key={`${e.kind}-${e.id}`}>
                <button
                  type="button"
                  className="entry"
                  onClick={() => e.mine && setEditing(e)}
                  aria-disabled={!e.mine}
                  title={e.mine ? undefined : `Registrado por ${e.memberName}: só quem registrou pode editar`}
                >
                  <span className="entry-main">
                    <span className="entry-desc">
                      {e.private && <span aria-label="Privado">🔒 </span>}
                      {e.description}
                    </span>
                    <span className="muted small">
                      {categoryLabel(e.kind, e.category)}
                      {e.memberName && ` · ${e.memberName}`}
                    </span>
                  </span>
                  <span className={`num ${e.kind === 'income' ? 'income' : ''}`}>
                    {e.kind === 'income' ? '+ ' : '− '}
                    {brl(e.amountCents)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}

      {editing && (
        <EditSheet
          entry={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            load();
          }}
        />
      )}
    </>
  );
}

export default function Page() {
  return (
    <Suspense>
      <AppShell>
        <Entries />
      </AppShell>
    </Suspense>
  );
}
