import { z } from 'zod';

export interface AudioInput {
  data: Buffer;
  mimeType: string;
}

/** Converte áudio em texto. A API do Claude não recebe áudio, então usamos um serviço de STT. */
export interface Transcriber {
  transcribe(audio: AudioInput): Promise<string>;
}

export interface OpenAICompatibleConfig {
  /** Endpoint `/audio/transcriptions` compatível com a API da OpenAI. */
  url: string;
  apiKey: string;
  model: string;
  language?: string;
  fetch?: typeof fetch;
}

const EXT: Record<string, string> = {
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/amr': 'amr',
  'audio/wav': 'wav',
  'audio/webm': 'webm',
};

const Response = z.object({ text: z.string() });

export function createOpenAICompatibleTranscriber(cfg: OpenAICompatibleConfig): Transcriber {
  const doFetch = cfg.fetch ?? fetch;
  return {
    async transcribe({ data, mimeType }) {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(data)], { type: mimeType }), `audio.${EXT[mimeType] ?? 'bin'}`);
      form.append('model', cfg.model);
      form.append('language', cfg.language ?? 'pt');
      form.append('response_format', 'json');
      const res = await doFetch(cfg.url, {
        method: 'POST',
        headers: { authorization: `Bearer ${cfg.apiKey}` },
        body: form,
      });
      if (!res.ok) throw new Error(`transcrição falhou (${res.status})`);
      return Response.parse(await res.json()).text.trim();
    },
  };
}
