import { describe, expect, it, vi } from 'vitest';
import { buildServer } from './server.js';
import type { InboundJob } from './whatsapp/payload.js';
import { signBody } from './whatsapp/signature.js';

const appSecret = 'app-secret-de-teste';
const verifyToken = 'verify-token';

function payload(messages: object[]) {
  return JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '123',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              contacts: [{ wa_id: '5567999998888', profile: { name: 'Maria' } }],
              messages,
            },
          },
        ],
      },
    ],
  });
}

const textMsg = { id: 'wamid.ABC', from: '5567999998888', timestamp: '1733600000', type: 'text', text: { body: 'oi' } };

async function setup(rateLimit?: { max: number; timeWindow: string }) {
  const enqueued: InboundJob[][] = [];
  const enqueueInbound = vi.fn(async (jobs: InboundJob[]) => {
    enqueued.push(jobs);
  });
  const app = await buildServer({ appSecret, verifyToken, enqueueInbound, rateLimit });
  return { app, enqueueInbound, enqueued };
}

function post(app: Awaited<ReturnType<typeof setup>>['app'], body: string, signature?: string) {
  return app.inject({
    method: 'POST',
    url: '/webhook',
    headers: { 'content-type': 'application/json', ...(signature ? { 'x-hub-signature-256': signature } : {}) },
    payload: body,
  });
}

describe('POST /webhook', () => {
  it('assinatura válida: 200 e enfileira a mensagem', async () => {
    const { app, enqueued } = await setup();
    const body = payload([textMsg]);
    const res = await post(app, body, signBody(body, appSecret));
    expect(res.statusCode).toBe(200);
    await vi.waitFor(() => expect(enqueued).toHaveLength(1));
    expect(enqueued[0]).toEqual([
      expect.objectContaining({ messageId: 'wamid.ABC', from: '5567999998888', profileName: 'Maria', type: 'text' }),
    ]);
  });

  it('assinatura inválida: 401 e não enfileira', async () => {
    const { app, enqueueInbound } = await setup();
    const body = payload([textMsg]);
    const res = await post(app, body, signBody(body, 'segredo-errado'));
    expect(res.statusCode).toBe(401);
    expect(enqueueInbound).not.toHaveBeenCalled();
  });

  it('sem assinatura: 401', async () => {
    const { app, enqueueInbound } = await setup();
    const res = await post(app, payload([textMsg]));
    expect(res.statusCode).toBe(401);
    expect(enqueueInbound).not.toHaveBeenCalled();
  });

  it('corpo adulterado após assinar: 401', async () => {
    const { app, enqueueInbound } = await setup();
    const body = payload([textMsg]);
    const res = await post(app, body.replace('oi', 'tchau'), signBody(body, appSecret));
    expect(res.statusCode).toBe(401);
    expect(enqueueInbound).not.toHaveBeenCalled();
  });

  it('evento só de status: 200 sem enfileirar', async () => {
    const { app, enqueueInbound } = await setup();
    const body = payload([]);
    const res = await post(app, body, signBody(body, appSecret));
    expect(res.statusCode).toBe(200);
    expect(enqueueInbound).not.toHaveBeenCalled();
  });

  it('falha ao enfileirar não muda a resposta 200', async () => {
    const app = await buildServer({
      appSecret,
      verifyToken,
      enqueueInbound: async () => {
        throw new Error('redis fora');
      },
    });
    const body = payload([textMsg]);
    const res = await post(app, body, signBody(body, appSecret));
    expect(res.statusCode).toBe(200);
  });

  it('aplica rate limit', async () => {
    const { app } = await setup({ max: 2, timeWindow: '1 minute' });
    const body = payload([]);
    const sig = signBody(body, appSecret);
    expect((await post(app, body, sig)).statusCode).toBe(200);
    expect((await post(app, body, sig)).statusCode).toBe(200);
    expect((await post(app, body, sig)).statusCode).toBe(429);
  });
});

describe('GET /webhook', () => {
  it('devolve hub.challenge com o token certo', async () => {
    const { app } = await setup();
    const res = await app.inject({
      method: 'GET',
      url: `/webhook?hub.mode=subscribe&hub.verify_token=${verifyToken}&hub.challenge=12345`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('12345');
  });

  it('403 com token errado', async () => {
    const { app } = await setup();
    const res = await app.inject({
      method: 'GET',
      url: '/webhook?hub.mode=subscribe&hub.verify_token=errado&hub.challenge=12345',
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('POST /stripe/webhook', () => {
  it('repassa corpo bruto e Stripe-Signature e devolve o status do handler', async () => {
    const stripeWebhook = vi.fn(async () => ({ status: 200 }));
    const app = await buildServer({ appSecret, verifyToken, enqueueInbound: async () => {}, stripeWebhook });
    const body = '{"id":"evt_1",  "type":"x"}';
    const res = await app.inject({
      method: 'POST',
      url: '/stripe/webhook',
      headers: { 'content-type': 'application/json', 'stripe-signature': 't=1,v1=abc' },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    const [raw, sig] = stripeWebhook.mock.calls[0] as unknown as [Buffer, string];
    expect(raw.toString()).toBe(body);
    expect(sig).toBe('t=1,v1=abc');
  });

  it('404 sem Stripe configurado', async () => {
    const { app } = await setup();
    const res = await app.inject({ method: 'POST', url: '/stripe/webhook', headers: { 'content-type': 'application/json' }, payload: '{}' });
    expect(res.statusCode).toBe(404);
  });
});
