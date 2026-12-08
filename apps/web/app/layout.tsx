import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import './globals.css';

export const metadata: Metadata = {
  title: 'Assessoria Financeira',
  description: 'Seu assistente financeiro no WhatsApp',
  robots: { index: false, follow: false },
  applicationName: 'Assessoria Financeira',
  // iPhone: "Adicionar à Tela de Início" abre em tela cheia, com este nome embaixo do ícone.
  appleWebApp: { capable: true, title: 'Assessoria', statusBarStyle: 'default' },
  formatDetection: { telephone: false },
  // O Next emite só mobile-web-app-capable; iPhones mais antigos ainda leem a variante da Apple.
  other: { 'apple-mobile-web-app-capable': 'yes' },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#f6f6f4' },
    { media: '(prefers-color-scheme: dark)', color: '#111111' },
  ],
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="pt-BR">
      <body>{children}</body>
    </html>
  );
}
