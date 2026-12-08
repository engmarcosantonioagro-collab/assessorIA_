import { randomBytes } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { encrypt } from '../crypto.js';
import { isWithinServiceWindow, sendTemplate, sendText } from './send.js';

const config = { apiVersion: 'v21.0', phoneNumberId: '999', accessToken: 'tok' };
const now = new Date('2026-12-07T12:00:00Z');
const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);

beforeAll(() => {
  process.env.ENCRYPTION_KEY = randomBytes(32).toString('base64');
});

function okFetch() {
  return vi.fn(async () => new Response(JSON.stringify({ messages: [{ id: 'wamid.OUT' }] }), { status: 200 }));
}

describe('janela de 24h', () => {
  it('limites', () => {
    expect(isWithinServiceWindow(null, now)).toBe(false);
    expect(isWithinServiceWindow(hoursAgo(23.9), now)).toBe(true);
    expect(isWithinServiceWindow(hoursAgo(24), now)).toBe(false);
  });

  it('sendText dentro da janela chama a API com o telefone decifrado', async () => {
    const fetch = okFetch();
    const u = { id: 'u1', phoneEnc: encrypt('5567999998888'), lastInboundAt: hoursAgo(1) };
    const res = await sendText(u, 'olá', { now: () => now, fetch, config });
    expect(res).toEqual({ ok: true, messageId: 'wamid.OUT' });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://graph.facebook.com/v21.0/999/messages');
    expect(JSON.parse(init.body as string)).toMatchObject({ to: '5567999998888', type: 'text', text: { body: 'olá' } });
  });

  it('sendText fora da janela não chama a API', async () => {
    const fetch = okFetch();
    const u = { id: 'u1', phoneEnc: encrypt('5567999998888'), lastInboundAt: hoursAgo(25) };
    expect(await sendText(u, 'olá', { now: () => now, fetch, config })).toEqual({ ok: false, reason: 'outside_window' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('sendTemplate funciona fora da janela', async () => {
    const fetch = okFetch();
    const u = { id: 'u1', phoneEnc: encrypt('5567999998888'), lastInboundAt: null };
    const res = await sendTemplate(u, 'lembrete', ['R$ 10,00'], { fetch, config });
    expect(res.ok).toBe(true);
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string).template).toEqual({
      name: 'lembrete',
      language: { code: 'pt_BR' },
      components: [{ type: 'body', parameters: [{ type: 'text', text: 'R$ 10,00' }] }],
    });
  });

  it('erro da API vira api_error', async () => {
    const fetch = vi.fn(async () => new Response('{"error":{}}', { status: 400 }));
    const u = { id: 'u1', phoneEnc: encrypt('5567999998888'), lastInboundAt: hoursAgo(1) };
    const res = await sendText(u, 'olá', { now: () => now, fetch, config });
    expect(res).toMatchObject({ ok: false, reason: 'api_error', status: 400 });
  });
});
