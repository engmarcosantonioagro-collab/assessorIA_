import { describe, expect, it } from 'vitest';
import { createFakeDb } from '../test/fake-db.js';
import { parseSummaryCommand, runSummaryCommand, summaryCmdMsg } from './summary-commands.js';
import { normalizeCommand } from './text.js';

describe('comandos do resumo semanal', () => {
  it('reconhece parar/ativar', () => {
    expect(parseSummaryCommand(normalizeCommand('Parar resumo!'))).toBe('stop');
    expect(parseSummaryCommand(normalizeCommand('ativar resumo'))).toBe('start');
    expect(parseSummaryCommand(normalizeCommand('resumo do mês'))).toBeNull();
  });

  it('atualiza o opt-in', async () => {
    const fake = createFakeDb();
    const u = await fake.raw.user.create({ data: { phoneHash: 'h', weeklySummaryOptIn: true } as never });
    const now = new Date('2026-12-07T12:00:00Z');
    expect(await runSummaryCommand(u as never, 'stop', fake.db, now)).toBe(summaryCmdMsg.stopped);
    expect(fake.userRows()[0]).toMatchObject({ weeklySummaryOptIn: false, weeklySummaryOptInAt: null });
    await runSummaryCommand(u as never, 'start', fake.db, now);
    expect(fake.userRows()[0]).toMatchObject({ weeklySummaryOptIn: true, weeklySummaryOptInAt: now });
  });
});
