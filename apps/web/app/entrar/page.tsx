'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { LoggedOut } from '../../components/AppShell';
import { api } from '../../lib/api';

/**
 * Destino do link mágico. O token vem no fragmento (#t=...), que não vai ao servidor:
 * a troca por sessão é um POST feito aqui, então pré-visualizações de link não o consomem.
 */
export default function Entrar() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const token = new URLSearchParams(window.location.hash.slice(1)).get('t');
    // Tira o token da barra de endereço e do histórico.
    window.history.replaceState(null, '', '/entrar');
    if (!token) {
      setError('Link incompleto.');
      return;
    }
    api('/auth/consume', { method: 'POST', body: { token } })
      .then(() => router.replace('/'))
      .catch(() => setError('Esse link expirou ou já foi usado.'));
  }, [router]);

  if (error) return <LoggedOut message={`${error} Peça um novo:`} />;
  return <main className="center muted">Entrando…</main>;
}
