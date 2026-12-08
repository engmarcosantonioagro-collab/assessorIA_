import { describe, expect, it, vi } from 'vitest';
import { createOpenAICompatibleTranscriber } from './transcribe.js';

describe('createOpenAICompatibleTranscriber', () => {
  it('envia multipart com modelo e idioma pt e devolve o texto', async () => {
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify({ text: '  uber 18 reais ' })));
    const t = createOpenAICompatibleTranscriber({ url: 'https://stt.example.com/v1/audio/transcriptions', apiKey: 'k', model: 'whisper-1', fetch });
    expect(await t.transcribe({ data: Buffer.from('ogg'), mimeType: 'audio/ogg' })).toBe('uber 18 reais');
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('https://stt.example.com/v1/audio/transcriptions');
    expect((init!.headers as Record<string, string>).authorization).toBe('Bearer k');
    const form = init!.body as FormData;
    expect(form.get('model')).toBe('whisper-1');
    expect(form.get('language')).toBe('pt');
    expect((form.get('file') as File).name).toBe('audio.ogg');
  });

  it('erro HTTP lança (o handler converte em mensagem amigável)', async () => {
    const fetch = vi.fn(async () => new Response('x', { status: 500 }));
    const t = createOpenAICompatibleTranscriber({ url: 'https://stt.example.com', apiKey: 'k', model: 'm', fetch });
    await expect(t.transcribe({ data: Buffer.from('a'), mimeType: 'audio/ogg' })).rejects.toThrow('500');
  });
});
