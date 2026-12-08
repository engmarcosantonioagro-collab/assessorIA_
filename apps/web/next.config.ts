import type { NextConfig } from 'next';

const workerUrl = process.env.WORKER_URL ?? 'http://localhost:3001';
const isDev = process.env.NODE_ENV !== 'production';

/**
 * CSP do painel. Tudo vem da própria origem (a API do worker passa pelo proxy /web/*).
 * 'unsafe-inline' em script-src é exigido pelos scripts inline de hidratação do App Router sem nonce;
 * trocar por nonce (middleware) é melhoria futura. Em dev o Next precisa de eval e WebSocket (HMR).
 */
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ''}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  `connect-src 'self'${isDev ? ' ws: wss:' : ''}`,
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  ...(isDev ? [] : ['upgrade-insecure-requests']),
].join('; ');

const securityHeaders = [
  { key: 'Content-Security-Policy', value: csp },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'no-referrer' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=()' },
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
  ...(isDev ? [] : [{ key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' }]),
];

const nextConfig: NextConfig = {
  transpilePackages: ['@assessoria/db'],
  poweredByHeader: false,
  // Os textos legais vivem em docs/legal/ (fora do app): entram no bundle do servidor.
  outputFileTracingIncludes: { '/termos': ['../../docs/legal/termos.md'], '/privacidade': ['../../docs/legal/privacidade.md'] },
  // A API do painel vive no worker (Fastify). O proxy deixa tudo na mesma origem:
  // o cookie de sessão é httpOnly + SameSite=Lax do próprio painel.
  async rewrites() {
    return [{ source: '/web/:path*', destination: `${workerUrl}/web/:path*` }];
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: securityHeaders,
      },
    ];
  },
};

export default nextConfig;
