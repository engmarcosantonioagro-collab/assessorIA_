import type { MetadataRoute } from 'next';

/**
 * Manifesto do app web instalável (PWA): "Adicionar à tela inicial" abre o painel em tela cheia, com ícone.
 * Sem service worker de propósito: nada de dados financeiros guardados em cache no aparelho.
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    id: '/',
    name: 'Assessoria Financeira',
    short_name: 'Assessoria',
    description: 'Seu assistente financeiro no WhatsApp: resumo, lançamentos e metas.',
    lang: 'pt-BR',
    dir: 'ltr',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    orientation: 'portrait',
    background_color: '#f6f6f4',
    theme_color: '#f6f6f4',
    categories: ['finance'],
    icons: [
      { src: '/icon/192', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icon/512', sizes: '512x512', type: 'image/png', purpose: 'any' },
      // O desenho fica dentro da zona segura (80% central): serve também como ícone adaptável do Android.
      { src: '/icon/512', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
}
