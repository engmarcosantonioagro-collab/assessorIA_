'use client';

import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, ApiError, type Me } from '../lib/api';
import { isInstalledApp, tokenFromLink } from '../lib/login-link';
import { Logo } from './Logo';
import { monthLabel, shiftMonth } from '../lib/format';

interface ShellCtx {
  me: Me;
  month: string;
}

const Ctx = createContext<ShellCtx | null>(null);

export function useShell(): ShellCtx {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useShell fora do AppShell');
  return ctx;
}

const TABS = [
  { href: '/', label: 'Resumo', icon: '📊' },
  { href: '/lancamentos', label: 'Lançamentos', icon: '🧾' },
  { href: '/metas', label: 'Metas', icon: '🎯' },
];

/** Casca das páginas logadas: carrega o usuário, seletor de mês (?mes=AAAA-MM) e navegação. */
export function AppShell({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [state, setState] = useState<'loading' | 'out' | 'error' | 'ok'>('loading');
  const params = useSearchParams();
  const pathname = usePathname();
  const router = useRouter();

  useEffect(() => {
    api<Me>('/me')
      .then((m) => {
        setMe(m);
        setState('ok');
      })
      .catch((e: unknown) => setState(e instanceof ApiError && e.status === 401 ? 'out' : 'error'));
  }, []);

  if (state === 'loading') return <main className="center muted">Carregando…</main>;
  if (state === 'out') return <LoggedOut />;
  if (state === 'error' || !me) return <main className="center">Não foi possível carregar o painel. Recarregue a página.</main>;

  const current = me.today.slice(0, 7);
  const raw = params.get('mes');
  const month = raw && /^\d{4}-\d{2}$/.test(raw) ? raw : current;
  const go = (m: string) => {
    const q = new URLSearchParams(params.toString());
    if (m === current) q.delete('mes');
    else q.set('mes', m);
    router.replace(`${pathname}${q.size ? `?${q}` : ''}`, { scroll: false });
  };
  const withMonth = (href: string) => (month === current ? href : `${href}?mes=${month}`);

  async function logout() {
    await api('/auth/logout', { method: 'POST' }).catch(() => undefined);
    setState('out');
  }

  return (
    <Ctx.Provider value={{ me, month }}>
      <header className="topbar">
        <div className="topbar-row">
          <span className="brand">
            Olá{me.name ? `, ${me.name.split(' ')[0]}` : ''} 👋
            {me.family && (
              <span className="family-badge" title={me.family.map((m) => m.name ?? 'Sem nome').join(', ')}>
                👨‍👩‍👧 Família · {me.family.length}
              </span>
            )}
          </span>
          <button type="button" className="link" onClick={logout}>
            Sair
          </button>
        </div>
        <nav className="month" aria-label="Mês">
          <button type="button" className="icon-btn" onClick={() => go(shiftMonth(month, -1))} aria-label="Mês anterior">
            ‹
          </button>
          <label className="month-label">
            <span>{monthLabel(month)}</span>
            <input type="month" value={month} max={current} onChange={(e) => e.target.value && go(e.target.value)} aria-label="Escolher mês" />
          </label>
          <button type="button" className="icon-btn" onClick={() => go(shiftMonth(month, 1))} disabled={month >= current} aria-label="Próximo mês">
            ›
          </button>
        </nav>
      </header>
      <main className="content">{children}</main>
      <nav className="tabs" aria-label="Seções">
        {TABS.map((t) => (
          <Link key={t.href} href={withMonth(t.href)} className={pathname === t.href ? 'tab active' : 'tab'} aria-current={pathname === t.href ? 'page' : undefined}>
            <span aria-hidden>{t.icon}</span>
            {t.label}
          </Link>
        ))}
      </nav>
    </Ctx.Provider>
  );
}

export function LoggedOut({ message }: { message?: string }) {
  const [installed, setInstalled] = useState(false);
  const [link, setLink] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => setInstalled(isInstalledApp()), []);

  async function enter(e: React.FormEvent) {
    e.preventDefault();
    const token = tokenFromLink(link);
    if (!token) {
      setError('Isso não parece o link do painel. Copie o link inteiro da mensagem do WhatsApp.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api('/auth/consume', { method: 'POST', body: { token } });
      window.location.replace('/');
    } catch {
      setError('Esse link expirou ou já foi usado. Mande painel de novo no WhatsApp.');
      setBusy(false);
    }
  }

  return (
    <main className="center narrow">
      <div className="brand-mark">
        <Logo size={56} />
        <span>Assessoria Financeira</span>
      </div>
      <h1>Entrar no painel</h1>
      {message && <p className="alert">{message}</p>}
      <p>
        Mande <strong>painel</strong> para o nosso WhatsApp. Você recebe um link de acesso que vale por 15 minutos.
      </p>
      <form onSubmit={enter} className="paste-link">
        <p className="muted">
          {installed
            ? 'No app, o link abre no navegador. Para entrar aqui: toque e segure o link no WhatsApp, copie e cole abaixo.'
            : 'O link abriu em outro lugar? Copie o link da mensagem e cole aqui.'}
        </p>
        <label>
          Link de acesso
          <input
            // Texto livre: aceita a mensagem inteira copiada do WhatsApp, não só a URL.
            type="text"
            inputMode="url"
            value={link}
            onChange={(e) => setLink(e.target.value)}
            placeholder="https://…/entrar#t=…"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            required
          />
        </label>
        {error && <p className="alert">{error}</p>}
        <button type="submit" className="primary block" disabled={busy}>
          {busy ? 'Entrando…' : 'Entrar'}
        </button>
      </form>
    </main>
  );
}
