import { describe, expect, it, vi } from 'vitest';
import { parseEnv } from './env.js';
import { buildServer, securityHeaders } from './server.js';

const base = { appSecret: 's', verifyToken: 'v', enqueueInbound: vi.fn(async () => {}) };

describe('headers de segurança e CORS', () => {
  it('toda resposta (inclusive 404 e erro) leva os headers; HSTS só quando ligado', async () => {
    const app = await buildServer({ ...base, hsts: true });
    for (const url of ['/health', '/nao-existe', '/webhook']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.headers, url).toMatchObject({
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
        'strict-transport-security': expect.stringContaining('max-age='),
      });
      expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    }
    const plain = await buildServer(base);
    expect((await plain.inject({ method: 'GET', url: '/health' })).headers['strict-transport-security']).toBeUndefined();
    expect(securityHeaders(false)).not.toHaveProperty('Strict-Transport-Security');
  });

  it('sem CORS: nenhuma origem recebe Access-Control-Allow-Origin, nem no preflight', async () => {
    const app = await buildServer({ ...base, web: { db: {} as never, appUrl: 'https://app.exemplo.com.br' } });
    const pre = await app.inject({
      method: 'OPTIONS',
      url: '/web/me',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET' },
    });
    expect(pre.headers['access-control-allow-origin']).toBeUndefined();
    const get = await app.inject({ method: 'GET', url: '/web/me', headers: { origin: 'https://evil.example' } });
    expect(get.headers['access-control-allow-origin']).toBeUndefined();
    expect(get.headers['access-control-allow-credentials']).toBeUndefined();
  });
});

describe('rate limit', () => {
  it('limite global vale para rotas sem limite próprio, com mensagem em português', async () => {
    const app = await buildServer({ ...base, globalRateLimit: { max: 2, timeWindow: '1 minute' } });
    await app.inject({ method: 'GET', url: '/health' });
    await app.inject({ method: 'GET', url: '/health' });
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(429);
    expect(res.json().error).toMatch(/Muitas requisições/);
  });

  it('atrás de proxy confiável, o balde é por IP do cliente (X-Forwarded-For), não do proxy', async () => {
    const app = await buildServer({ ...base, trustProxy: 1, globalRateLimit: { max: 1, timeWindow: '1 minute' } });
    const from = (ip: string) => app.inject({ method: 'GET', url: '/health', remoteAddress: '10.0.0.1', headers: { 'x-forwarded-for': ip } });
    expect((await from('200.1.1.1')).statusCode).toBe(200);
    expect((await from('200.2.2.2')).statusCode).toBe(200);
    expect((await from('200.1.1.1')).statusCode).toBe(429);
  });

  it('sem trustProxy, X-Forwarded-For forjado não escapa do limite', async () => {
    const app = await buildServer({ ...base, globalRateLimit: { max: 1, timeWindow: '1 minute' } });
    const from = (ip: string) => app.inject({ method: 'GET', url: '/health', remoteAddress: '10.0.0.1', headers: { 'x-forwarded-for': ip } });
    expect((await from('1.1.1.1')).statusCode).toBe(200);
    expect((await from('2.2.2.2')).statusCode).toBe(429);
  });

  it('com a lista de redes do Fly (fly.worker.toml), acha o cliente direto ou via painel e ignora XFF forjado', async () => {
    const app = await buildServer({
      ...base,
      trustProxy: ['loopback', '172.16.0.0/12', 'fdaa::/16'],
      globalRateLimit: { max: 1, timeWindow: '1 minute' },
    });
    // Direto pelo proxy do Fly: o cliente forja um IP à esquerda, o proxy acrescenta o real.
    const direct = (xff: string) => app.inject({ method: 'GET', url: '/health', remoteAddress: '172.19.0.5', headers: { 'x-forwarded-for': xff } });
    // Pelo painel (rede privada): proxy do Fly -> Next -> worker.
    const viaWeb = (xff: string) => app.inject({ method: 'GET', url: '/health', remoteAddress: 'fdaa:0:1::3', headers: { 'x-forwarded-for': xff } });
    expect((await direct('9.9.9.9, 200.1.1.1')).statusCode).toBe(200);
    expect((await direct('8.8.8.8, 200.1.1.1')).statusCode).toBe(429); // forjar outro IP não zera o balde
    expect((await viaWeb('200.1.1.1, 172.19.0.5')).statusCode).toBe(429); // mesmo cliente, vindo pelo painel
    expect((await viaWeb('200.2.2.2, 172.19.0.5')).statusCode).toBe(200); // outro cliente pelo painel tem balde próprio
  });
});

describe('logs', () => {
  it('querystring (hub.verify_token) não vai para o log', async () => {
    const lines: string[] = [];
    const app = await buildServer({ ...base, logger: true });
    // Captura o stream do logger do Fastify.
    const stream = (app.log as unknown as { [k: symbol]: { stream: { write: (s: string) => void } } });
    const sym = Object.getOwnPropertySymbols(stream).find((s) => String(s) === 'Symbol(pino.stream)');
    (stream as unknown as Record<symbol, { write: (s: string) => void }>)[sym!] = { write: (s: string) => lines.push(s) };
    await app.inject({ method: 'GET', url: '/webhook?hub.mode=subscribe&hub.verify_token=SEGREDO123&hub.challenge=1' });
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('\n')).not.toContain('SEGREDO123');
  });
});

describe('env de produção', () => {
  const ok = {
    NODE_ENV: 'production',
    WHATSAPP_PHONE_NUMBER_ID: '1',
    WHATSAPP_ACCESS_TOKEN: 't',
    WHATSAPP_VERIFY_TOKEN: 'v',
    WHATSAPP_APP_SECRET: 's',
    APP_URL: 'https://app.exemplo.com.br',
    TERMS_URL: 'https://app.exemplo.com.br/termos',
    PRIVACY_URL: 'https://app.exemplo.com.br/privacidade',
  };

  it('aceita configuração completa e interpreta TRUST_PROXY', () => {
    expect(parseEnv({ ...ok, TRUST_PROXY: '2' }).TRUST_PROXY).toBe(2);
    expect(parseEnv({ ...ok, TRUST_PROXY: '10.0.0.0/8, 127.0.0.1' }).TRUST_PROXY).toEqual(['10.0.0.0/8', '127.0.0.1']);
    expect(parseEnv(ok).TRUST_PROXY).toBe(false);
  });

  it.each([
    ['APP_URL em localhost', { APP_URL: 'http://localhost:3000' }],
    ['termos sem https', { TERMS_URL: 'http://app.exemplo.com.br/termos' }],
    ['Stripe sem segredo do webhook', { STRIPE_SECRET_KEY: 'sk_live_x' }],
    ['chave de teste do Stripe', { STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec' }],
  ])('recusa %s', (_name, over) => {
    expect(() => parseEnv({ ...ok, ...over })).toThrow();
  });
});
