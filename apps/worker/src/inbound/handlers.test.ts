import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DateTime } from 'luxon';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryHistory } from '../history.js';
import { mediaMsg } from '../media/messages.js';
import type { HandleOptions } from '../orchestrator.js';
import type { Receipt } from '../receipts/extract.js';
import { createMemoryPendingStore } from '../receipts/pending.js';
import { createFakeFinanceDb } from '../test/fake-db.js';
import { MEDIA_CONFIG, metaFetch, oggOpus } from '../test/media.js';
import type { InboundJob } from '../whatsapp/payload.js';
import { StatementParseError, StatementTooLargeError } from '../import/index.js';
import { createHandlers, DEFAULT_MEDIA_LIMITS as DEFAULT_LIMITS, type HandlerDeps } from './handlers.js';

const NOW = new Date('2026-12-07T15:00:00Z');
const user = { id: 'u1', timezone: 'America/Campo_Grande' } as never;
const job = (type: string, body: object) =>
  ({ messageId: 'w', from: '1', timestamp: '1', type, message: { id: 'w', from: '1', timestamp: '1', type, ...body } }) as unknown as InboundJob;
const textJob = (t: string) => job('text', { text: { body: t } });
const audioJob = () => job('audio', { audio: { id: 'a1', mime_type: 'audio/ogg; codecs=opus', voice: true } });
const imageJob = (mime = 'image/jpeg', caption?: string) => job('image', { image: { id: 'i1', mime_type: mime, caption } });

const receipt = (r: Partial<Receipt> = {}): Receipt => ({
  is_receipt: true,
  merchant: 'Supermercado Bom Preço',
  total_cents: 12345,
  date: '2026-12-05',
  category: 'MERCADO',
  ...r,
});

let sent: string[];
let fin: ReturnType<typeof createFakeFinanceDb>;
let pending: ReturnType<typeof createMemoryPendingStore>;
let history: ReturnType<typeof createMemoryHistory>;
let tmpRoot: string;
let handleMessage: ReturnType<typeof vi.fn<(u: unknown, text: string, opts?: HandleOptions) => Promise<string>>>;

function deps(over: Partial<HandlerDeps> = {}, fetchBytes = oggOpus(10), mime?: string): HandlerDeps {
  return {
    orchestrator: { handleMessage },
    sendText: async (_u, t) => {
      sent.push(t);
      return { ok: true, messageId: 'm' };
    },
    db: fin.db,
    history,
    pending,
    receipts: { extract: vi.fn(async () => receipt()) },
    transcriber: { transcribe: vi.fn(async () => 'mercado cinquenta reais') },
    media: { fetch: metaFetch(fetchBytes, mime ? { mime } : {}), config: MEDIA_CONFIG, tmpRoot },
    limits: { audioMaxBytes: 1024 * 1024, audioMaxSeconds: 60, imageMaxBytes: 1024 * 1024, documentMaxBytes: 2 * 1024 * 1024 },
    now: () => NOW,
    ...over,
  };
}

beforeEach(async () => {
  sent = [];
  fin = createFakeFinanceDb();
  pending = createMemoryPendingStore();
  history = createMemoryHistory();
  tmpRoot = await mkdtemp(join(tmpdir(), 'handlers-test-'));
  handleMessage = vi.fn(async () => '✅ registrado');
});

describe('texto', () => {
  it('passa o texto ao orquestrador e envia a resposta', async () => {
    await createHandlers(deps()).text({ user, job: textJob('mercado 50') });
    expect(handleMessage).toHaveBeenCalledWith(user, 'mercado 50', { source: 'TEXT' });
    expect(sent).toEqual(['✅ registrado']);
  });
});

describe('áudio', () => {
  it('baixa, transcreve, passa ao orquestrador e apaga o arquivo', async () => {
    const d = deps();
    const result = await createHandlers(d).audio({ user, job: audioJob() });
    expect(d.transcriber!.transcribe).toHaveBeenCalledWith({ data: expect.any(Buffer), mimeType: 'audio/ogg' });
    expect(handleMessage).toHaveBeenCalledWith(user, 'mercado cinquenta reais', { source: 'AUDIO' });
    expect(sent).toEqual([`${mediaMsg.heard('mercado cinquenta reais')}\n\n✅ registrado`]);
    expect(result).toBeUndefined();
    expect(await readdir(tmpRoot)).toEqual([]);
  });

  it('áudio longo demais não é transcrito', async () => {
    const d = deps({}, oggOpus(61));
    await createHandlers(d).audio({ user, job: audioJob() });
    expect(d.transcriber!.transcribe).not.toHaveBeenCalled();
    expect(sent).toEqual([mediaMsg.audioTooLong(60)]);
    expect(await readdir(tmpRoot)).toEqual([]);
  });

  it('áudio grande demais recebe mensagem amigável', async () => {
    const d = deps({ limits: { audioMaxBytes: 10, audioMaxSeconds: 60, imageMaxBytes: 10, documentMaxBytes: 2 * 1024 * 1024 } });
    await createHandlers(d).audio({ user, job: audioJob() });
    expect(sent).toEqual([mediaMsg.audioTooBig(10)]);
    expect(d.transcriber!.transcribe).not.toHaveBeenCalled();
  });

  it('sem transcritor configurado avisa que não ouve áudios', async () => {
    await createHandlers(deps({ transcriber: undefined })).audio({ user, job: audioJob() });
    expect(sent).toEqual([mediaMsg.audioUnavailable]);
  });

  it('falha na transcrição: mensagem amigável, sem lançar, arquivo apagado', async () => {
    const d = deps({ transcriber: { transcribe: async () => Promise.reject(new Error('503')) } });
    await createHandlers(d).audio({ user, job: audioJob() });
    expect(sent).toEqual([mediaMsg.audioError]);
    expect(await readdir(tmpRoot)).toEqual([]);
  });

  it('transcrição vazia pede para repetir', async () => {
    await createHandlers(deps({ transcriber: { transcribe: async () => '' } })).audio({ user, job: audioJob() });
    expect(sent).toEqual([mediaMsg.audioEmpty]);
  });
});

describe('imagem', () => {
  const image = (d: HandlerDeps) => createHandlers(d).image({ user, job: imageJob('image/jpeg', 'compras') });

  it('extrai o comprovante, pede confirmação e não grava ainda', async () => {
    const d = deps({}, Buffer.from('jpeg'), 'image/jpeg');
    const result = await image(d);
    expect(d.receipts.extract).toHaveBeenCalledWith(expect.objectContaining({ mimeType: 'image/jpeg', caption: 'compras' }));
    expect(fin.expenses).toHaveLength(0);
    expect(await pending.get('u1')).toEqual({ merchant: 'Supermercado Bom Preço', totalCents: 12345, date: '2026-12-05', category: 'MERCADO' });
    expect(sent[0]).toContain('R$ 123,45');
    expect(sent[0]).toContain('05/12/2026');
    expect(sent[0]).toContain('SIM');
    expect(result).toEqual({ awaitingReply: true });
    expect(await readdir(tmpRoot)).toEqual([]);
  });

  it('SIM grava o gasto com origem IMAGE na data do comprovante', async () => {
    const d = deps({}, Buffer.from('jpeg'), 'image/jpeg');
    await image(d);
    sent = [];
    const result = await createHandlers(d).text({ user, job: textJob('Sim!') });
    expect(fin.expenses).toHaveLength(1);
    expect(fin.expenses[0]).toMatchObject({ amountCents: 12345, category: 'MERCADO', description: 'Supermercado Bom Preço', source: 'IMAGE' });
    expect(DateTime.fromJSDate(fin.expenses[0]!.paidAt as Date, { zone: 'America/Campo_Grande' }).toISODate()).toBe('2026-12-05');
    expect(sent).toEqual([mediaMsg.receiptSaved({ merchant: 'Supermercado Bom Preço', totalCents: 12345, category: 'MERCADO', date: '2026-12-05' })]);
    expect(await pending.get('u1')).toBeNull();
    expect(handleMessage).not.toHaveBeenCalled();
    expect(result).toBeUndefined();
  });

  it('NÃO descarta sem gravar', async () => {
    const d = deps({}, Buffer.from('jpeg'), 'image/jpeg');
    await image(d);
    sent = [];
    await createHandlers(d).text({ user, job: textJob('não') });
    expect(fin.expenses).toHaveLength(0);
    expect(sent).toEqual([mediaMsg.receiptDiscarded]);
    expect(await pending.get('u1')).toBeNull();
  });

  it('correção vai ao orquestrador com o comprovante como contexto', async () => {
    const d = deps({}, Buffer.from('jpeg'), 'image/jpeg');
    await image(d);
    handleMessage.mockImplementationOnce(async (_u, _t, opts) => {
      opts?.onToolResult?.('registrar_gasto', true);
      return '✅ Registrado R$ 120,50';
    });
    const result = await createHandlers(d).text({ user, job: textJob('valor 120,50') });
    const opts = handleMessage.mock.calls[0]![2]!;
    expect(opts.source).toBe('IMAGE');
    expect(opts.extraContext).toContain('total_centavos=12345');
    expect(opts.extraContext).toContain('"Supermercado Bom Preço"');
    expect(await pending.get('u1')).toBeNull();
    expect(result).toBeUndefined();
  });

  it('se o orquestrador não registrar, o comprovante continua pendente', async () => {
    const d = deps({}, Buffer.from('jpeg'), 'image/jpeg');
    await image(d);
    const result = await createHandlers(d).text({ user, job: textJob('quanto gastei hoje?') });
    expect(await pending.get('u1')).not.toBeNull();
    expect(result).toEqual({ awaitingReply: true });
  });

  it('sem total lido, SIM não grava e o pedido vai ao orquestrador', async () => {
    const d = deps({ receipts: { extract: async () => receipt({ total_cents: null }) } }, Buffer.from('jpeg'), 'image/jpeg');
    await image(d);
    expect(sent[0]).toContain('Qual foi o valor total');
    await createHandlers(d).text({ user, job: textJob('sim') });
    expect(fin.expenses).toHaveLength(0);
    expect(handleMessage).toHaveBeenCalled();
  });

  it('data futura é ignorada (vira hoje)', async () => {
    const d = deps({ receipts: { extract: async () => receipt({ date: '2027-01-10' }) } }, Buffer.from('jpeg'), 'image/jpeg');
    await image(d);
    expect((await pending.get('u1'))!.date).toBeNull();
  });

  it('foto que não é comprovante', async () => {
    const d = deps({ receipts: { extract: async () => receipt({ is_receipt: false }) } }, Buffer.from('jpeg'), 'image/jpeg');
    await image(d);
    expect(sent).toEqual([mediaMsg.notReceipt]);
    expect(await pending.get('u1')).toBeNull();
  });

  it('imagem grande demais', async () => {
    const d = deps({ limits: { audioMaxBytes: 10, audioMaxSeconds: 60, imageMaxBytes: 2, documentMaxBytes: 2 * 1024 * 1024 } }, Buffer.from('jpeg'), 'image/jpeg');
    await image(d);
    expect(sent).toEqual([mediaMsg.imageTooBig(2)]);
    expect(d.receipts.extract).not.toHaveBeenCalled();
  });

  it('formato não suportado nem é baixado', async () => {
    const d = deps({}, Buffer.from('x'), 'image/heic');
    await createHandlers(d).image({ user, job: imageJob('image/heic') });
    expect(sent).toEqual([mediaMsg.imageUnsupported]);
    expect(d.media!.fetch).not.toHaveBeenCalled();
  });

  it('erro na extração: mensagem amigável e arquivo apagado', async () => {
    const d = deps({ receipts: { extract: async () => Promise.reject(new Error('api')) } }, Buffer.from('jpeg'), 'image/jpeg');
    await image(d);
    expect(sent).toEqual([mediaMsg.imageError]);
    expect(await readdir(tmpRoot)).toEqual([]);
  });
});

describe('documento (extrato)', () => {
  const docJob = (filename?: string) => job('document', { document: { id: 'd1', filename, mime_type: 'text/csv' } });
  const csv = Buffer.from('data;valor;descricao\n01/11/2026;-10,00;Loja\n');

  it('importa, responde com o resumo, guarda no histórico e apaga o arquivo', async () => {
    const importStatement = vi.fn(async () => ({ inserted: 3, skipped: 2 }));
    const d = deps({ importer: { importStatement } }, csv, 'text/csv');
    const result = await createHandlers(d).document({ user, job: docJob('extrato.csv') });
    expect(importStatement).toHaveBeenCalledWith(user, csv, 'extrato.csv');
    expect(sent).toEqual([mediaMsg.statementImported({ inserted: 3, skipped: 2 })]);
    expect(sent[0]).toContain('*3* lançamentos novos');
    expect(result).toBeUndefined();
    expect(await history.get('u1')).toEqual([
      { role: 'user', content: '[extrato enviado]' },
      { role: 'assistant', content: sent[0] },
    ]);
    expect(await readdir(tmpRoot)).toEqual([]);
  });

  it.each([undefined, 'extrato.pdf', 'foto.jpg'])('arquivo "%s" não suportado: explica OFX/CSV sem baixar', async (name) => {
    const importStatement = vi.fn();
    const d = deps({ importer: { importStatement } }, csv);
    await createHandlers(d).document({ user, job: docJob(name) });
    expect(importStatement).not.toHaveBeenCalled();
    expect(sent).toEqual([mediaMsg.statementUnsupported]);
  });

  it('arquivo grande demais', async () => {
    const importStatement = vi.fn();
    const d = deps({ importer: { importStatement }, limits: { ...DEFAULT_LIMITS, documentMaxBytes: 5 } }, csv);
    await createHandlers(d).document({ user, job: docJob('a.csv') });
    expect(importStatement).not.toHaveBeenCalled();
    expect(sent).toEqual([mediaMsg.statementTooBig(5)]);
  });

  it.each([
    [new StatementParseError('unsupported_format', 'x'), mediaMsg.statementUnsupported],
    [new StatementParseError('no_transactions', 'x'), mediaMsg.statementEmpty],
    [new StatementTooLargeError(), mediaMsg.statementTooManyRows],
    [new Error('db fora'), mediaMsg.statementError],
  ])('erro %s vira mensagem amigável e o arquivo é apagado', async (err, reply) => {
    const d = deps({ importer: { importStatement: async () => Promise.reject(err) } }, csv);
    const result = await createHandlers(d).document({ user, job: docJob('a.csv') });
    expect(sent).toEqual([reply]);
    expect(result).toEqual({ awaitingReply: true });
    expect(await readdir(tmpRoot)).toEqual([]);
  });

  it('sem importador configurado', async () => {
    await createHandlers(deps()).document({ user, job: docJob('a.csv') });
    expect(sent).toEqual([mediaMsg.statementUnsupported]);
  });
});
