import { createHash } from 'node:crypto';
import { mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { getEnv } from '../env.js';

/** Mídia maior que o limite configurado (checado antes e durante o download). */
export class MediaTooLargeError extends Error {
  constructor(
    readonly size: number,
    readonly limit: number,
  ) {
    super(`mídia de ${size} bytes excede o limite de ${limit}`);
  }
}

export interface MediaConfig {
  apiVersion: string;
  accessToken: string;
}

export interface MediaDeps {
  fetch?: typeof fetch;
  config?: MediaConfig;
  /** Diretório base para arquivos temporários (padrão: tmp do sistema). */
  tmpRoot?: string;
}

export interface MediaFile {
  path: string;
  data: Buffer;
  mimeType: string;
  size: number;
}

const MediaInfo = z.object({
  url: z.string().url(),
  mime_type: z.string(),
  sha256: z.string().optional(),
  file_size: z.coerce.number().int().nonnegative().optional(),
});

/** Só baixamos de hosts da Meta: o token vai no header e não pode vazar para outro domínio. */
export function isTrustedMediaUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return (
      url.protocol === 'https:' &&
      ['.fbsbx.com', '.facebook.com', '.whatsapp.net'].some((suffix) => url.hostname.endsWith(suffix))
    );
  } catch {
    return false;
  }
}

function defaultConfig(): MediaConfig {
  const env = getEnv();
  return { apiVersion: env.WHATSAPP_API_VERSION, accessToken: env.WHATSAPP_ACCESS_TOKEN };
}

/**
 * Baixa a mídia para um diretório temporário exclusivo, chama `fn` e **sempre** apaga o
 * diretório no final (sucesso ou erro). O conteúdo não é guardado em nenhum outro lugar.
 */
export async function withMediaFile<T>(
  mediaId: string,
  maxBytes: number,
  fn: (file: MediaFile) => Promise<T>,
  deps: MediaDeps = {},
): Promise<T> {
  const doFetch = deps.fetch ?? fetch;
  const config = deps.config ?? defaultConfig();
  const auth = { authorization: `Bearer ${config.accessToken}` };

  const infoRes = await doFetch(
    `https://graph.facebook.com/${config.apiVersion}/${encodeURIComponent(mediaId)}`,
    { headers: auth },
  );
  if (!infoRes.ok) throw new Error(`falha ao obter metadados da mídia (${infoRes.status})`);
  const info = MediaInfo.parse(await infoRes.json());
  if (info.file_size !== undefined && info.file_size > maxBytes) {
    throw new MediaTooLargeError(info.file_size, maxBytes);
  }
  if (!isTrustedMediaUrl(info.url)) throw new Error('URL de mídia fora dos domínios da Meta');

  const dir = await mkdtemp(join(deps.tmpRoot ?? tmpdir(), 'assessoria-media-'));
  try {
    const path = join(dir, 'media');
    const res = await doFetch(info.url, { headers: auth });
    if (!res.ok || !res.body) throw new Error(`falha ao baixar mídia (${res.status})`);

    // Grava em streaming, abortando assim que passar do limite.
    const hash = createHash('sha256');
    let size = 0;
    const fh = await open(path, 'w', 0o600);
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        size += chunk.byteLength;
        if (size > maxBytes) throw new MediaTooLargeError(size, maxBytes);
        hash.update(chunk);
        await fh.write(chunk);
      }
    } finally {
      await fh.close();
    }

    if (info.sha256 && hash.digest('hex') !== info.sha256.toLowerCase()) {
      throw new Error('sha256 da mídia não confere');
    }

    const data = await readFile(path);
    return await fn({ path, data, mimeType: info.mime_type.split(';')[0]!.trim(), size });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
