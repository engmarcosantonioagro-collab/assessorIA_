import { createHash } from 'node:crypto';
import { vi } from 'vitest';

export const MEDIA_CONFIG = { apiVersion: 'v21.0', accessToken: 'tok' };

/** fetch falso da Meta: 1ª chamada devolve metadados, 2ª o binário. */
export function metaFetch(
  bytes: Buffer,
  opts: { mime?: string; fileSize?: number | null; url?: string; sha256?: string } = {},
) {
  return vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.startsWith('https://graph.facebook.com/')) {
      return new Response(
        JSON.stringify({
          id: 'media1',
          url: opts.url ?? 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1',
          mime_type: opts.mime ?? 'audio/ogg; codecs=opus',
          sha256: opts.sha256 ?? createHash('sha256').update(bytes).digest('hex'),
          ...(opts.fileSize === null ? {} : { file_size: opts.fileSize ?? bytes.length }),
        }),
      );
    }
    return new Response(new Uint8Array(bytes));
  });
}

/** Arquivo OGG Opus mínimo com a duração pedida (em segundos). */
export function oggOpus(seconds: number, preSkip = 312): Buffer {
  const page = (granule: bigint, payload: Buffer) => {
    const h = Buffer.alloc(28);
    h.write('OggS', 0, 'latin1');
    h.writeBigInt64LE(granule, 6);
    h.writeUInt8(1, 26); // 1 segmento
    h.writeUInt8(payload.length, 27);
    return Buffer.concat([h, payload]);
  };
  const head = Buffer.alloc(19);
  head.write('OpusHead', 0, 'latin1');
  head.writeUInt8(1, 8);
  head.writeUInt8(1, 9);
  head.writeUInt16LE(preSkip, 10);
  head.writeUInt32LE(48_000, 12);
  const audio = Buffer.alloc(40, 7);
  return Buffer.concat([page(0n, head), page(BigInt(seconds * 48_000 + preSkip), audio)]);
}
