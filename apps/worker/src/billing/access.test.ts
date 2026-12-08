import { describe, expect, it } from 'vitest';
import { ACCESS_GRACE_MS, hasAccess, isTrialEligible } from './access.js';

const now = new Date('2026-12-07T12:00:00Z');
const future = new Date('2026-12-20T00:00:00Z');
const base = { plan: 'PRO' as const, subscriptionStatus: 'ACTIVE' as const, trialEndsAt: null, currentPeriodEnd: future };

describe('hasAccess', () => {
  it.each([
    ['ACTIVE', true],
    ['TRIALING', true],
    ['PAST_DUE', true],
    ['UNPAID', false],
    ['CANCELED', false],
    ['INCOMPLETE', false],
    ['INCOMPLETE_EXPIRED', false],
    ['PAUSED', false],
    ['NONE', false],
  ] as const)('status %s → %s', (status, expected) => {
    expect(hasAccess({ ...base, subscriptionStatus: status, trialEndsAt: future }, now)).toBe(expected);
  });

  it('plano FREE nunca tem acesso', () => {
    expect(hasAccess({ ...base, plan: 'FREE' }, now)).toBe(false);
  });

  it('Família tem acesso', () => {
    expect(hasAccess({ ...base, plan: 'FAMILY' }, now)).toBe(true);
  });

  it('respeita a folga depois do fim do período (webhook perdido)', () => {
    const end = new Date(now.getTime() - ACCESS_GRACE_MS + 60_000);
    expect(hasAccess({ ...base, currentPeriodEnd: end }, now)).toBe(true);
    expect(hasAccess({ ...base, currentPeriodEnd: new Date(now.getTime() - ACCESS_GRACE_MS - 60_000) }, now)).toBe(false);
  });

  it('trial usa trialEndsAt', () => {
    const old = new Date('2026-11-01T00:00:00Z');
    expect(hasAccess({ ...base, subscriptionStatus: 'TRIALING', trialEndsAt: old }, now)).toBe(false);
  });
});

describe('isTrialEligible', () => {
  it('só quem nunca teve trial', () => {
    expect(isTrialEligible({ trialEndsAt: null })).toBe(true);
    expect(isTrialEligible({ trialEndsAt: now })).toBe(false);
  });
});
