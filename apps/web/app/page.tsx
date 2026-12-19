'use client';

import Link from 'next/link';
import { Suspense, useEffect, useState } from 'react';
import { AppShell, useShell } from '../components/AppShell';
import { CategoryBars } from '../components/CategoryBars';
import { GoalProgress } from '../components/GoalCard';
import { api, type Summary } from '../lib/api';
import { brl, categoryLabel } from '../lib/format';

function Dashboard() {
  const { month, me } = useShell();
  const [data, setData] = useState<Summary | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setData(null);
    setError(null);
    api<Summary>(`/summary?month=${month}`).then(setData, (e: Error) => setError(e.message));
  }, [month]);

  if (error) return <p className="alert">{error}</p>;
  if (!data) return <p className="muted">Carregando…</p>;

  const diff = data.expenseCents - data.previousExpenseCents;
  const pct = data.previousExpenseCents ? Math.round((Math.abs(diff) / data.previousExpenseCents) * 100) : null;
  const goals = [...data.goals].sort((a, b) => Number(b.exceeded) - Number(a.exceeded) || Number(b.atRisk) - Number(a.atRisk) || b.pct - a.pct);

  return (
    <>
      <section className="tiles">
        <div className="tile hero">
          <span className="tile-label">{me.family ? 'Gastos da família no mês' : 'Gastos no mês'}</span>
          <span className="tile-value">{brl(data.expenseCents)}</span>
          <span className="muted small">
            {pct === null
              ? 'sem gastos no mês anterior para comparar'
              : diff === 0
                ? 'igual ao mês anterior'
                : `${pct}% ${diff > 0 ? 'a mais' : 'a menos'} que o mês anterior (${brl(data.previousExpenseCents)})`}
          </span>
        </div>
        <div className="tile">
          <span className="tile-label">Receitas</span>
          <span className="tile-value small-value">{brl(data.incomeCents)}</span>
        </div>
        <div className="tile">
          <span className="tile-label">Saldo</span>
          <span className="tile-value small-value">{data.balanceCents < 0 ? `− ${brl(-data.balanceCents)}` : brl(data.balanceCents)}</span>
        </div>
      </section>

      {data.expensesByCategory.length ? (
        <CategoryBars title="Gastos por categoria" items={data.expensesByCategory} label={(c) => categoryLabel('expense', c)} />
      ) : (
        <div className="card empty">
          <p>Nenhum gasto neste mês.</p>
          <p className="muted small">
            Registre pelo WhatsApp, ex.: <em>mercado 52,30</em>
          </p>
        </div>
      )}

      {goals.length > 0 && (
        <section className="card">
          <div className="card-title row">
            <span>Metas</span>
            <Link href={`/metas${month ? `?mes=${month}` : ''}`} className="link">
              Gerenciar
            </Link>
          </div>
          {goals.map((g) => (
            <GoalProgress key={g.id} g={g} />
          ))}
        </section>
      )}

      {data.incomesByCategory.length > 0 && (
        <CategoryBars title="Receitas por categoria" items={data.incomesByCategory} label={(c) => categoryLabel('income', c)} />
      )}

      <section className="card report-card">
        {me.hasAccess ? (
          <a href={`/web/report/${data.month}.pdf`} className="link" download>
            Baixar relatório do mês em PDF
          </a>
        ) : (
          <p className="muted small">
            Relatório mensal em PDF: disponível no plano Pro (digite <em>assinar</em> no WhatsApp).
          </p>
        )}
      </section>
    </>
  );
}

'use client';

import Link from 'next/link';
import { Suspense, useEffect, useState } from 'react';
import { Logo } from '../components/Logo';

function LandingPage() {
  return (
    <main className="landing-container">
      <div className="landing-content">
        <div className="landing-logo">
          <Logo size={64} />
        </div>
        <h1 className="landing-title">Sua conversa que rende</h1>
        <p className="landing-subtitle">
          O assistente financeiro inteligente direto no seu WhatsApp. Controle gastos, defina metas e organize suas finanças sem esforço.
        </p>
        <div className="landing-actions">
          <Link href="/entrar" className="btn-primary">
            Entrar com WhatsApp
          </Link>
          <p className="landing-footer-note muted small">
            Simples, rápido e seguro. Sem senhas para lembrar.
          </p>
        </div>
      </div>
    </main>
  );
}

export default function Page() {
  const [isLoggedIn, setIsLoggedIn] = useState<boolean | null>(null);

  useEffect(() => {
    api<{ id: string }>('/me')
      .then(() => setIsLoggedIn(true))
      .catch(() => setIsLoggedIn(false));
  }, []);

  if (isLoggedIn === null) {
    return <p className="muted" style={{ padding: '2rem', textAlign: 'center' }}>Carregando…</p>;
  }

  if (isLoggedIn) {
    return (
      <Suspense>
        <AppShell>
          <Dashboard />
        </AppShell>
      </Suspense>
    );
  }

  return <LandingPage />;
}
