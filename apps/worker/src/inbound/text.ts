import { z } from 'zod';
import type { InboundJob } from '../whatsapp/payload.js';

const TextMessage = z.object({ text: z.object({ body: z.string() }) });

/** Corpo de uma mensagem de texto, ou null se não for texto. */
export function getTextBody(job: InboundJob): string | null {
  if (job.type !== 'text') return null;
  const parsed = TextMessage.safeParse(job.message);
  return parsed.success ? parsed.data.text.body : null;
}

/** Minúsculas, sem acentos, sem pontuação nas pontas e espaços colapsados — para comparar comandos. */
export function normalizeCommand(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s?]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const YES = new Set(['sim', 's', 'quero', 'sim quero', 'pode ser', 'pode', 'claro', 'ok', 'isso', 'confirmo', 'pode registrar', 'registra']);
const NO = new Set(['nao', 'n', 'nao quero', 'agora nao', 'cancelar', 'cancela', 'descartar', 'descarta']);

/** Resposta afirmativa curta (comando já normalizado). */
export function isYes(cmd: string): boolean {
  return YES.has(cmd);
}

/** Resposta negativa curta (comando já normalizado). */
export function isNo(cmd: string): boolean {
  return NO.has(cmd);
}
