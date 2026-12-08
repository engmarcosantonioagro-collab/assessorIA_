import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeDb } from '../test/fake-db.js';
import { runTrialReminders, TRIAL_REMINDER_TEMPLATE } from './trial-reminder.js';

const NOW = new Date('2026-12-07T13:10:00Z');
const inDays = (d: number) => new Date(NOW.getTime() + d * 24 * 60 * 60 * 1000);
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 60 * 60 * 1000);

let fake: ReturnType<typeof createFakeDb>;
let sendText: ReturnType<typeof vi.fn>;
let sendTemplate: ReturnType<typeof vi.fn>;
const deps = () => ({ db: fake.db, sendText: sendText as never, sendTemplate: sendTemplate as never, now: () => NOW });

let n = 0;
async function trialUser(over: Record<string, unknown>) {
  return fake.raw.user.create({
    data: { phoneHash: `h${++n}`, name: 'Ana Paula', plan: 'PRO', subscriptionStatus: 'TRIALING', ...over } as never,
  });
}

beforeEach(() => {
  fake = createFakeDb();
  sendText = vi.fn(async () => ({ ok: true, messageId: 'm' }));
  sendTemplate = vi.fn(async () => ({ ok: true, messageId: 'm' }));
});

describe('runTrialReminders', () => {
  it('avisa só quem termina o trial nos próximos 3 dias', async () => {
    await trialUser({ id: 'soon', trialEndsAt: inDays(2.5), lastInboundAt: hoursAgo(48) });
    await trialUser({ id: 'later', trialEndsAt: inDays(5) });
    await trialUser({ id: 'past', trialEndsAt: inDays(-1) });
    await trialUser({ id: 'active', subscriptionStatus: 'ACTIVE', trialEndsAt: inDays(2) });
    await trialUser({ id: 'done', trialEndsAt: inDays(2), trialReminderSentAt: hoursAgo(1) });

    expect(await runTrialReminders(deps())).toEqual({ sent: 1, failed: 0 });
    expect(sendTemplate).toHaveBeenCalledTimes(1);
    expect(sendTemplate.mock.calls[0]![0].id).toBe('soon');
  });

  it('fora da janela de 24h usa o template; dentro, texto livre', async () => {
    await trialUser({ id: 'out', trialEndsAt: new Date('2026-12-10T12:00:00Z'), lastInboundAt: hoursAgo(30) });
    await trialUser({ id: 'in', trialEndsAt: new Date('2026-12-10T12:00:00Z'), lastInboundAt: hoursAgo(2) });
    await runTrialReminders(deps());
    expect(sendTemplate).toHaveBeenCalledWith(expect.objectContaining({ id: 'out' }), TRIAL_REMINDER_TEMPLATE, ['Ana', 'Pro', '10/12/2026']);
    expect(sendText).toHaveBeenCalledWith(expect.objectContaining({ id: 'in' }), expect.stringContaining('termina em 10/12/2026'));
    expect(sendText.mock.calls[0]![1]).toContain('será cobrada');
  });

  it('assinatura já cancelada recebe texto sem falar em cobrança', async () => {
    await trialUser({ id: 'c', trialEndsAt: inDays(2), lastInboundAt: hoursAgo(1), cancelAtPeriodEnd: true });
    await runTrialReminders(deps());
    expect(sendText.mock.calls[0]![1]).toContain('volta ao plano gratuito');
  });

  it('é idempotente: segunda execução não reenvia', async () => {
    await trialUser({ id: 'a', trialEndsAt: inDays(2) });
    await runTrialReminders(deps());
    await runTrialReminders(deps());
    expect(sendTemplate).toHaveBeenCalledTimes(1);
    expect(fake.userRows()[0]!.trialReminderSentAt).toEqual(NOW);
  });

  it('falha no envio libera para tentar na próxima hora', async () => {
    await trialUser({ id: 'a', trialEndsAt: inDays(2) });
    sendTemplate.mockResolvedValueOnce({ ok: false, reason: 'api_error', status: 500, error: 'x' });
    expect(await runTrialReminders(deps())).toEqual({ sent: 0, failed: 1 });
    expect(fake.userRows()[0]!.trialReminderSentAt).toBeNull();
    expect(await runTrialReminders(deps())).toEqual({ sent: 1, failed: 0 });
  });
});
