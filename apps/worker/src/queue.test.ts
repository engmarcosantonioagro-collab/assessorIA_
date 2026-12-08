import { describe, expect, it, vi } from 'vitest';
import { inboundJobId, makeEnqueueInbound } from './queue.js';
import type { InboundJob } from './whatsapp/payload.js';

describe('enqueue inbound', () => {
  it('usa jobId derivado do message.id (dedupe) e sem ":"', async () => {
    const addBulk = vi.fn(async (_jobs: unknown[]) => []);
    const job = { messageId: 'wamid.A:B', from: '5567999998888', timestamp: '1', type: 'text' } as InboundJob;
    await makeEnqueueInbound({ addBulk } as never)([job, job]);
    const calls = addBulk.mock.calls[0]![0] as { opts: { jobId: string } }[];
    expect(calls.map((c) => c.opts.jobId)).toEqual(['msg_wamid.A_B', 'msg_wamid.A_B']);
    expect(inboundJobId('wamid.X')).toBe(inboundJobId('wamid.X'));
  });
});
