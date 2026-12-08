import type Anthropic from '@anthropic-ai/sdk';
import { DateTime } from 'luxon';
import { describe, expect, it, vi } from 'vitest';
import type { MessagesClient } from '../orchestrator.js';
import { createReceiptExtractor } from './extract.js';

function client(response: Partial<Anthropic.Beta.BetaMessage>) {
  const create = vi.fn(async (_body: Anthropic.Beta.MessageCreateParamsNonStreaming) => ({
    stop_reason: 'end_turn',
    content: [],
    ...response,
  }) as unknown as Anthropic.Beta.BetaMessage);
  return { client: { beta: { messages: { create } } } as MessagesClient, create };
}
const now = DateTime.fromISO('2026-12-07T10:00:00', { zone: 'America/Campo_Grande' });
const json = (o: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(o) }] }) as unknown as Partial<Anthropic.Beta.BetaMessage>;

describe('createReceiptExtractor', () => {
  it('envia a imagem com structured output e valida o resultado', async () => {
    const receipt = { is_receipt: true, merchant: 'Supermercado Bom Preço', total_cents: 12345, date: '2026-12-05', category: 'MERCADO' };
    const { client: c, create } = client(json(receipt));
    const out = await createReceiptExtractor({ client: c, model: 'claude-opus-5-5' }).extract({
      data: Buffer.from('img'),
      mimeType: 'image/jpeg',
      caption: 'compras da semana',
      now,
    });
    expect(out).toEqual(receipt);

    const body = create.mock.calls[0]![0];
    expect(body.model).toBe('claude-opus-5-5');
    expect(body.output_config?.format?.type).toBe('json_schema');
    const content = body.messages[0]!.content as Anthropic.Beta.BetaContentBlockParam[];
    expect(content[0]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: Buffer.from('img').toString('base64') } });
    expect((content[1] as Anthropic.Beta.BetaTextBlockParam).text).toContain('2026-12-07');
    expect((content[1] as Anthropic.Beta.BetaTextBlockParam).text).toContain('compras da semana');
  });

  it('rejeita saída fora do schema', async () => {
    const { client: c } = client(json({ is_receipt: true, merchant: 'x', total_cents: 12.5, date: '05/12', category: 'X' }));
    await expect(
      createReceiptExtractor({ client: c, model: 'm' }).extract({ data: Buffer.from('i'), mimeType: 'image/png', now }),
    ).rejects.toThrow('formato inválido');
  });

  it('recusa vira "não é comprovante"', async () => {
    const { client: c } = client({ stop_reason: 'refusal' });
    const out = await createReceiptExtractor({ client: c, model: 'm' }).extract({ data: Buffer.from('i'), mimeType: 'image/png', now });
    expect(out.is_receipt).toBe(false);
  });
});
