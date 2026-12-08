import { decrypt } from '../crypto.js';
import { getEnv } from '../env.js';

/** A Meta só permite mensagem livre até 24h após a última mensagem do usuário. */
export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface Recipient {
  id: string;
  phoneEnc: string;
  lastInboundAt: Date | null;
}

export type SendResult =
  | { ok: true; messageId: string | undefined }
  | { ok: false; reason: 'outside_window' }
  | { ok: false; reason: 'api_error'; status: number; error: string };

export interface SendDeps {
  now?: () => Date;
  fetch?: typeof fetch;
  config?: { apiVersion: string; phoneNumberId: string; accessToken: string };
}

export function isWithinServiceWindow(lastInboundAt: Date | null, now: Date): boolean {
  if (!lastInboundAt) return false;
  const elapsed = now.getTime() - lastInboundAt.getTime();
  return elapsed >= 0 && elapsed < SERVICE_WINDOW_MS;
}

/** Texto livre. Fora da janela de 24h não chama a API e retorna `outside_window` (use sendTemplate). */
export async function sendText(u: Recipient, text: string, deps: SendDeps = {}): Promise<SendResult> {
  const now = deps.now?.() ?? new Date();
  if (!isWithinServiceWindow(u.lastInboundAt, now)) return { ok: false, reason: 'outside_window' };
  return post(u, { type: 'text', text: { body: text, preview_url: false } }, deps);
}

/** Template aprovado na Meta. Permitido a qualquer momento. `params` preenchem {{1}}, {{2}}... do corpo. */
export async function sendTemplate(
  u: Recipient,
  name: string,
  params: string[] = [],
  deps: SendDeps & { language?: string } = {},
): Promise<SendResult> {
  const components =
    params.length > 0
      ? [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text })) }]
      : undefined;
  return post(
    u,
    { type: 'template', template: { name, language: { code: deps.language ?? 'pt_BR' }, components } },
    deps,
  );
}

export interface DocumentPayload {
  data: Buffer;
  filename: string;
  mimeType: string;
  caption?: string;
}

/** Sobe um arquivo da memória para a Meta (`POST /{phone-number-id}/media`) e devolve o media id. */
export async function uploadMedia(
  doc: DocumentPayload,
  deps: SendDeps = {},
): Promise<{ ok: true; id: string } | { ok: false; reason: 'api_error'; status: number; error: string }> {
  const config = deps.config ?? defaultConfig();
  const doFetch = deps.fetch ?? fetch;
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', doc.mimeType);
  form.append('file', new Blob([new Uint8Array(doc.data)], { type: doc.mimeType }), doc.filename);
  const up = await doFetch(`https://graph.facebook.com/${config.apiVersion}/${config.phoneNumberId}/media`, {
    method: 'POST',
    headers: { authorization: `Bearer ${config.accessToken}` },
    body: form,
  });
  if (!up.ok) return { ok: false, reason: 'api_error', status: up.status, error: (await up.text()).slice(0, 500) };
  const { id } = (await up.json()) as { id: string };
  return { ok: true, id };
}

/**
 * Documento (ex.: exportação de dados, relatório). Sobe o arquivo e envia como mensagem `document`.
 * É mensagem livre: só dentro da janela de 24h. Nada é gravado em disco.
 */
export async function sendDocument(u: Recipient, doc: DocumentPayload, deps: SendDeps = {}): Promise<SendResult> {
  const now = deps.now?.() ?? new Date();
  if (!isWithinServiceWindow(u.lastInboundAt, now)) return { ok: false, reason: 'outside_window' };
  const up = await uploadMedia(doc, deps);
  if (!up.ok) return up;
  return post(u, { type: 'document', document: { id: up.id, filename: doc.filename, ...(doc.caption ? { caption: doc.caption } : {}) } }, deps);
}

/**
 * Template aprovado com cabeçalho do tipo DOCUMENT (ex.: relatório mensal fora da janela de 24h).
 * `params` preenchem {{1}}, {{2}}... do corpo.
 */
export async function sendDocumentTemplate(
  u: Recipient,
  name: string,
  params: string[],
  doc: DocumentPayload,
  deps: SendDeps & { language?: string } = {},
): Promise<SendResult> {
  const up = await uploadMedia(doc, deps);
  if (!up.ok) return up;
  const components = [
    { type: 'header', parameters: [{ type: 'document', document: { id: up.id, filename: doc.filename } }] },
    ...(params.length ? [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text })) }] : []),
  ];
  return post(u, { type: 'template', template: { name, language: { code: deps.language ?? 'pt_BR' }, components } }, deps);
}

async function post(u: Recipient, message: Record<string, unknown>, deps: SendDeps): Promise<SendResult> {
  const config = deps.config ?? defaultConfig();
  const doFetch = deps.fetch ?? fetch;
  const url = `https://graph.facebook.com/${config.apiVersion}/${config.phoneNumberId}/messages`;
  const res = await doFetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${config.accessToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: decrypt(u.phoneEnc),
      ...message,
    }),
  });
  if (!res.ok) {
    // Corpo de erro da Meta não contém o telefone; truncado por segurança.
    return { ok: false, reason: 'api_error', status: res.status, error: (await res.text()).slice(0, 500) };
  }
  const body = (await res.json()) as { messages?: { id: string }[] };
  return { ok: true, messageId: body.messages?.[0]?.id };
}

function defaultConfig() {
  const env = getEnv();
  return {
    apiVersion: env.WHATSAPP_API_VERSION,
    phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID,
    accessToken: env.WHATSAPP_ACCESS_TOKEN,
  };
}
