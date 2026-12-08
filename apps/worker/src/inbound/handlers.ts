import type { PrismaClient, User } from '@assessoria/db';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { entryInstant, nowIn } from '../dates.js';
import type { HistoryStore } from '../history.js';
import { mediaMsg } from '../media/messages.js';
import { oggDurationSeconds } from '../media/ogg.js';
import type { Transcriber } from '../media/transcribe.js';
import type { Orchestrator } from '../orchestrator.js';
import { isSupportedImage, type Receipt, type ReceiptExtractor } from '../receipts/extract.js';
import { pendingContext, type PendingReceipt, type PendingStore } from '../receipts/pending.js';
import { MediaTooLargeError, withMediaFile, type MediaDeps } from '../whatsapp/media.js';
import { StatementParseError, StatementTooLargeError, type ImportResult } from '../import/index.js';
import type { InboundJob } from '../whatsapp/payload.js';
import type { Recipient, SendResult } from '../whatsapp/send.js';
import { getTextBody, isNo, isYes, normalizeCommand } from './text.js';

export const SUPPORTED_TYPES = ['text', 'audio', 'image', 'document'] as const;
export type SupportedType = (typeof SUPPORTED_TYPES)[number];

export function isSupportedType(type: string): type is SupportedType {
  return (SUPPORTED_TYPES as readonly string[]).includes(type);
}

export interface HandlerContext {
  user: User;
  job: InboundJob;
}

/** `awaitingReply`: o handler fez uma pergunta e espera a próxima mensagem (o onboarding não deve avançar). */
export interface HandlerResult {
  awaitingReply?: boolean;
}

export type Handler = (ctx: HandlerContext) => Promise<HandlerResult | void>;

/** Handlers sem efeito (útil em testes e antes de configurar a IA). */
export const defaultHandlers: Record<SupportedType, Handler> = {
  text: async () => {},
  audio: async () => {},
  image: async () => {},
  document: async () => {},
};

export interface MediaLimits {
  audioMaxBytes: number;
  audioMaxSeconds: number;
  imageMaxBytes: number;
  documentMaxBytes: number;
}

export const DEFAULT_MEDIA_LIMITS: MediaLimits = {
  audioMaxBytes: 5 * 1024 * 1024,
  audioMaxSeconds: 180,
  imageMaxBytes: 5 * 1024 * 1024,
  documentMaxBytes: 2 * 1024 * 1024,
};

export interface HandlerDeps {
  orchestrator: Orchestrator;
  sendText: (u: Recipient, text: string) => Promise<SendResult>;
  db: Pick<PrismaClient, 'expense'>;
  history: HistoryStore;
  pending: PendingStore;
  receipts: ReceiptExtractor;
  /** Importação de extrato (OFX/CSV). Sem ela, documentos recebem uma mensagem amigável. */
  importer?: { importStatement(u: User, buf: Buffer, filename: string): Promise<ImportResult> };
  /** Sem transcritor configurado, áudios recebem uma mensagem amigável. */
  transcriber?: Transcriber;
  media?: MediaDeps;
  limits?: MediaLimits;
  now?: () => Date;
  log?: { warn: (obj: object, msg: string) => void; error: (obj: object, msg: string) => void };
}

const AudioMessage = z.object({ audio: z.object({ id: z.string().min(1), mime_type: z.string().optional() }) });
const DocumentMessage = z.object({
  document: z.object({ id: z.string().min(1), filename: z.string().optional(), mime_type: z.string().optional() }),
});
const ImageMessage = z.object({
  image: z.object({ id: z.string().min(1), mime_type: z.string().optional(), caption: z.string().optional() }),
});

export function createHandlers(deps: HandlerDeps): Record<SupportedType, Handler> {
  const limits = deps.limits ?? DEFAULT_MEDIA_LIMITS;
  const now = (u: User) => nowIn(u.timezone, deps.now?.());

  const send = async (u: User, text: string) => {
    const res = await deps.sendText(u, text);
    if (!res.ok) deps.log?.warn({ userId: u.id, reason: res.reason }, 'handler: falha ao enviar');
  };
  const remember = async (u: User, userText: string, reply: string) => {
    try {
      await deps.history.append(u.id, [
        { role: 'user', content: userText },
        { role: 'assistant', content: reply },
      ]);
    } catch (err) {
      deps.log?.warn({ userId: u.id, err: (err as Error).message }, 'handler: falha ao salvar histórico');
    }
  };

  async function saveReceipt(u: User, r: PendingReceipt & { totalCents: number }): Promise<string> {
    await deps.db.expense.create({
      data: {
        userId: u.id,
        amountCents: r.totalCents,
        category: r.category,
        description: r.merchant ?? 'Comprovante',
        paidAt: entryInstant(r.date ?? undefined, now(u)),
        source: 'IMAGE',
      },
    });
    await deps.pending.clear(u.id);
    return mediaMsg.receiptSaved(r);
  }

  /**
   * Texto do usuário (digitado ou transcrito). Se há comprovante pendente, SIM/NÃO resolvem
   * direto; qualquer outra coisa vai ao orquestrador com o comprovante como contexto.
   */
  async function handleUserText(
    u: User,
    body: string,
    source: 'TEXT' | 'AUDIO',
    prefix = '',
  ): Promise<HandlerResult | void> {
    const pending = await deps.pending.get(u.id);
    if (!pending) {
      const reply = await deps.orchestrator.handleMessage(u, body, { source });
      await send(u, prefix + reply);
      return;
    }

    const cmd = normalizeCommand(body);
    if (isYes(cmd) && pending.totalCents !== null) {
      const reply = await saveReceipt(u, { ...pending, totalCents: pending.totalCents });
      await send(u, prefix + reply);
      await remember(u, body, reply);
      return;
    }
    if (isNo(cmd)) {
      await deps.pending.clear(u.id);
      await send(u, prefix + mediaMsg.receiptDiscarded);
      await remember(u, body, mediaMsg.receiptDiscarded);
      return;
    }

    let saved = false;
    const reply = await deps.orchestrator.handleMessage(u, body, {
      source: 'IMAGE',
      extraContext: pendingContext(pending),
      onToolResult: (name, ok) => {
        if (name === 'registrar_gasto' && ok) saved = true;
      },
    });
    if (saved) await deps.pending.clear(u.id);
    await send(u, prefix + reply);
    return saved ? undefined : { awaitingReply: true };
  }

  return {
    ...defaultHandlers,

    text: async ({ user, job }) => {
      const body = getTextBody(job);
      if (!body?.trim()) return;
      return handleUserText(user, body, 'TEXT');
    },

    audio: async ({ user, job }) => {
      if (!deps.transcriber) {
        await send(user, mediaMsg.audioUnavailable);
        return { awaitingReply: true };
      }
      const msg = AudioMessage.safeParse(job.message);
      if (!msg.success) {
        await send(user, mediaMsg.audioError);
        return { awaitingReply: true };
      }

      let outcome: { tooLong: true } | { text: string };
      try {
        outcome = await withMediaFile(
          msg.data.audio.id,
          limits.audioMaxBytes,
          async (file) => {
            // Mensagens de voz do WhatsApp são OGG/Opus; para outros formatos vale só o limite de tamanho.
            const seconds = /ogg|opus/.test(file.mimeType) ? oggDurationSeconds(file.data) : null;
            if (seconds !== null && seconds > limits.audioMaxSeconds) return { tooLong: true as const };
            return { text: await deps.transcriber!.transcribe({ data: file.data, mimeType: file.mimeType }) };
          },
          deps.media,
        );
      } catch (err) {
        if (err instanceof MediaTooLargeError) {
          await send(user, mediaMsg.audioTooBig(limits.audioMaxBytes));
        } else {
          deps.log?.error({ userId: user.id, err: (err as Error).message }, 'audio: falha ao processar');
          await send(user, mediaMsg.audioError);
        }
        return { awaitingReply: true };
      }

      if ('tooLong' in outcome) {
        await send(user, mediaMsg.audioTooLong(limits.audioMaxSeconds));
        return { awaitingReply: true };
      }
      if (!outcome.text) {
        await send(user, mediaMsg.audioEmpty);
        return { awaitingReply: true };
      }
      return handleUserText(user, outcome.text, 'AUDIO', `${mediaMsg.heard(outcome.text)}\n\n`);
    },

    image: async ({ user, job }) => {
      const msg = ImageMessage.safeParse(job.message);
      if (!msg.success) {
        await send(user, mediaMsg.imageError);
        return { awaitingReply: true };
      }
      const { id, mime_type: declaredMime, caption } = msg.data.image;
      if (declaredMime && !isSupportedImage(declaredMime.split(';')[0]!.trim())) {
        await send(user, mediaMsg.imageUnsupported);
        return { awaitingReply: true };
      }

      let receipt: Receipt | 'unsupported';
      try {
        receipt = await withMediaFile(
          id,
          limits.imageMaxBytes,
          async (file) => {
            if (!isSupportedImage(file.mimeType)) return 'unsupported' as const;
            return deps.receipts.extract({ data: file.data, mimeType: file.mimeType, caption, now: now(user), userId: user.id });
          },
          deps.media,
        );
      } catch (err) {
        if (err instanceof MediaTooLargeError) {
          await send(user, mediaMsg.imageTooBig(limits.imageMaxBytes));
        } else {
          deps.log?.error({ userId: user.id, err: (err as Error).message }, 'image: falha ao processar');
          await send(user, mediaMsg.imageError);
        }
        return { awaitingReply: true };
      }

      if (receipt === 'unsupported') {
        await send(user, mediaMsg.imageUnsupported);
        return { awaitingReply: true };
      }
      if (!receipt.is_receipt) {
        await send(user, mediaMsg.notReceipt);
        return { awaitingReply: true };
      }

      const today = now(user).startOf('day');
      const date =
        receipt.date && DateTime.fromISO(receipt.date, { zone: today.zone }) <= today.endOf('day') ? receipt.date : null;
      const pending: PendingReceipt = {
        merchant: receipt.merchant,
        totalCents: receipt.total_cents,
        date,
        category: receipt.category ?? 'OUTROS',
      };
      await deps.pending.set(user.id, pending);
      const reply = mediaMsg.receiptConfirm(pending);
      await send(user, reply);
      await remember(user, '[foto de comprovante]', reply);
      return { awaitingReply: true };
    },

    document: async ({ user, job }) => {
      const msg = DocumentMessage.safeParse(job.message);
      if (!deps.importer || !msg.success) {
        await send(user, mediaMsg.statementUnsupported);
        return { awaitingReply: true };
      }
      const { id, filename = '' } = msg.data.document;
      if (!/\.(ofx|qfx|csv|txt)$/i.test(filename)) {
        await send(user, mediaMsg.statementUnsupported);
        return { awaitingReply: true };
      }

      let result: ImportResult;
      try {
        result = await withMediaFile(id, limits.documentMaxBytes, (file) => deps.importer!.importStatement(user, file.data, filename), deps.media);
      } catch (err) {
        let reply: string = mediaMsg.statementError;
        if (err instanceof MediaTooLargeError) reply = mediaMsg.statementTooBig(limits.documentMaxBytes);
        else if (err instanceof StatementTooLargeError) reply = mediaMsg.statementTooManyRows;
        else if (err instanceof StatementParseError) reply = err.code === 'no_transactions' ? mediaMsg.statementEmpty : mediaMsg.statementUnsupported;
        // Sem conteúdo do arquivo nem nome no log (pode conter dados do extrato).
        else deps.log?.error({ userId: user.id, err: (err as Error).message }, 'document: falha ao importar');
        await send(user, reply);
        return { awaitingReply: true };
      }
      const reply = mediaMsg.statementImported(result);
      await send(user, reply);
      await remember(user, '[extrato enviado]', reply);
    },
  };
}
