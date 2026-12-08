import { mkdtemp, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { MEDIA_CONFIG, metaFetch } from '../test/media.js';
import { isTrustedMediaUrl, MediaTooLargeError, withMediaFile } from './media.js';

let tmpRoot: string;
beforeEach(async () => {
  tmpRoot = await mkdtemp(join(tmpdir(), 'media-test-'));
});
const leftovers = () => readdir(tmpRoot);
const bytes = Buffer.from('conteúdo de teste da mídia');

describe('withMediaFile', () => {
  it('baixa, entrega o conteúdo e apaga o arquivo temporário', async () => {
    const fetch = metaFetch(bytes);
    let seenPath = '';
    const out = await withMediaFile(
      'media1',
      1024,
      async (file) => {
        seenPath = file.path;
        expect((await stat(file.path)).size).toBe(bytes.length);
        return { mime: file.mimeType, text: file.data.toString() };
      },
      { fetch, config: MEDIA_CONFIG, tmpRoot },
    );
    expect(out).toEqual({ mime: 'audio/ogg', text: bytes.toString() });
    expect(seenPath.startsWith(tmpRoot)).toBe(true);
    expect(await leftovers()).toEqual([]);
    // token só vai para a Graph API e para o host da Meta
    expect(fetch.mock.calls.map((c) => new URL(String(c[0])).hostname)).toEqual(['graph.facebook.com', 'lookaside.fbsbx.com']);
  });

  it('apaga o arquivo mesmo quando o processamento falha', async () => {
    await expect(
      withMediaFile('m', 1024, async () => {
        throw new Error('boom');
      }, { fetch: metaFetch(bytes), config: MEDIA_CONFIG, tmpRoot }),
    ).rejects.toThrow('boom');
    expect(await leftovers()).toEqual([]);
  });

  it('recusa pelo file_size antes de baixar', async () => {
    const fetch = metaFetch(bytes, { fileSize: 10_000 });
    await expect(withMediaFile('m', 1024, async () => 1, { fetch, config: MEDIA_CONFIG, tmpRoot })).rejects.toBeInstanceOf(
      MediaTooLargeError,
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await leftovers()).toEqual([]);
  });

  it('corta o download quando passa do limite sem file_size', async () => {
    const big = Buffer.alloc(5_000, 1);
    await expect(
      withMediaFile('m', 1024, async () => 1, { fetch: metaFetch(big, { fileSize: null }), config: MEDIA_CONFIG, tmpRoot }),
    ).rejects.toBeInstanceOf(MediaTooLargeError);
    expect(await leftovers()).toEqual([]);
  });

  it('recusa URL fora da Meta e sha256 divergente', async () => {
    await expect(
      withMediaFile('m', 1024, async () => 1, { fetch: metaFetch(bytes, { url: 'https://evil.example.com/x' }), config: MEDIA_CONFIG, tmpRoot }),
    ).rejects.toThrow('fora dos domínios');
    await expect(
      withMediaFile('m', 1024, async () => 1, { fetch: metaFetch(bytes, { sha256: 'ab'.repeat(32) }), config: MEDIA_CONFIG, tmpRoot }),
    ).rejects.toThrow('sha256');
    expect(await leftovers()).toEqual([]);
  });
});

describe('isTrustedMediaUrl', () => {
  it.each([
    ['https://lookaside.fbsbx.com/x', true],
    ['https://mmg.whatsapp.net/x', true],
    ['http://lookaside.fbsbx.com/x', false],
    ['https://fbsbx.com.evil.io/x', false],
    ['not a url', false],
  ])('%s → %s', (url, ok) => expect(isTrustedMediaUrl(url)).toBe(ok));
});
