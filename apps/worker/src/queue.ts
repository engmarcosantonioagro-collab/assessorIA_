import { Queue, type JobsOptions } from 'bullmq';
import { Redis } from 'ioredis';
import type { InboundJob } from './whatsapp/payload.js';

export const INBOUND_QUEUE = 'inbound';

export function createRedis(url: string): Redis {
  // BullMQ exige maxRetriesPerRequest = null nas conexões de worker.
  return new Redis(url, { maxRetriesPerRequest: null });
}

/** jobId derivado do message.id: a Meta reenvia o mesmo webhook, e o BullMQ ignora jobId repetido. */
export function inboundJobId(messageId: string): string {
  // BullMQ não aceita ":" em ids customizados.
  return `msg_${messageId.replaceAll(':', '_')}`;
}

export const INBOUND_JOB_OPTIONS: JobsOptions = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 2_000 },
  // Mantém o job concluído por 24h para que reenvios da Meta continuem deduplicados.
  removeOnComplete: { age: 24 * 60 * 60 },
  removeOnFail: { age: 7 * 24 * 60 * 60 },
};

export function createInboundQueue(connection: Redis): Queue<InboundJob> {
  return new Queue<InboundJob>(INBOUND_QUEUE, { connection });
}

export function makeEnqueueInbound(queue: Pick<Queue<InboundJob>, 'addBulk'>) {
  return async (jobs: InboundJob[]): Promise<void> => {
    await queue.addBulk(
      jobs.map((data) => ({
        name: data.type,
        data,
        opts: { ...INBOUND_JOB_OPTIONS, jobId: inboundJobId(data.messageId) },
      })),
    );
  };
}
