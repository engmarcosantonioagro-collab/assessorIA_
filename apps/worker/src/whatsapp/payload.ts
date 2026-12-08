import { z } from 'zod';

/** Subconjunto do payload de webhook da WhatsApp Cloud API v21 que usamos. Campos extras são mantidos. */
export const IncomingMessageSchema = z.looseObject({
  id: z.string().min(1),
  from: z.string().min(1),
  timestamp: z.string(),
  type: z.string(),
});
export type IncomingMessage = z.infer<typeof IncomingMessageSchema>;

const ContactSchema = z.looseObject({
  wa_id: z.string(),
  profile: z.looseObject({ name: z.string().optional() }).optional(),
});

export const WebhookPayloadSchema = z.looseObject({
  object: z.string(),
  entry: z.array(
    z.looseObject({
      changes: z.array(
        z.looseObject({
          field: z.string().optional(),
          value: z.looseObject({
            contacts: z.array(ContactSchema).optional(),
            messages: z.array(IncomingMessageSchema).optional(),
          }),
        }),
      ),
    }),
  ),
});
export type WebhookPayload = z.infer<typeof WebhookPayloadSchema>;

/** Dados de um job da fila "inbound". */
export interface InboundJob {
  messageId: string;
  /** wa_id do remetente (telefone, só dígitos). PII: nunca logar. */
  from: string;
  profileName?: string;
  /** Unix epoch em segundos (string), como vem da Meta. */
  timestamp: string;
  type: string;
  message: IncomingMessage;
}

/** Extrai as mensagens de um payload (ignora statuses e demais eventos). */
export function extractInboundJobs(payload: WebhookPayload): InboundJob[] {
  const jobs: InboundJob[] = [];
  for (const entry of payload.entry) {
    for (const change of entry.changes) {
      const { messages = [], contacts = [] } = change.value;
      for (const message of messages) {
        const contact = contacts.find((c) => c.wa_id === message.from);
        jobs.push({
          messageId: message.id,
          from: message.from,
          profileName: contact?.profile?.name,
          timestamp: message.timestamp,
          type: message.type,
          message,
        });
      }
    }
  }
  return jobs;
}
