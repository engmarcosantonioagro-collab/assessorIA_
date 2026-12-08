import { TooManyLinksError, webMsg } from '../web/auth.js';
import { randomBytes } from 'node:crypto';
import { OnboardingStep } from '@assessoria/db';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { decrypt, hashPhone } from '../crypto.js';
import { HELP_TEXT, msg } from '../onboarding/messages.js';
import { createFakeDb } from '../test/fake-db.js';
import type { InboundJob } from '../whatsapp/payload.js';
import { billingMsg } from '../billing/commands.js';
import { premiumBlockedMessage } from '../billing/access.js';
import { DAILY_CAP_TEXT, FALLBACK_TEXT, processInbound } from './process.js';

beforeAll(() => {
  process.env.ENCRYPTION_KEY = randomBytes(32).toString('base64');
  process.env.PHONE_HASH_KEY = randomBytes(32).toString('base64');
});

const PHONE = '5567999998888';
const now = new Date('2026-12-07T12:00:00Z');
const terms = { version: '2026-12-01', termsUrl: 'https://ex.com/termos', privacyUrl: 'https://ex.com/privacidade' };

let n = 0;
function textJob(body: string): InboundJob {
  const id = `wamid.${++n}`;
  return {
    messageId: id,
    from: PHONE,
    profileName: 'Maria',
    timestamp: '1733600000',
    type: 'text',
    message: { id, from: PHONE, timestamp: '1733600000', type: 'text', text: { body } },
  };
}
function mediaJob(type: string): InboundJob {
  const id = `wamid.${++n}`;
  return { messageId: id, from: PHONE, timestamp: '1733600000', type, message: { id, from: PHONE, timestamp: '1', type } };
}

let fake: ReturnType<typeof createFakeDb>;
let sent: string[];
let handlers: Record<'text' | 'audio' | 'image' | 'document', ReturnType<typeof vi.fn>>;

function deps() {
  return {
    db: fake.db,
    sendText: async (_u: unknown, text: string) => {
      sent.push(text);
      return { ok: true as const, messageId: 'm' };
    },
    terms,
    handlers,
    now: () => now,
  };
}
const send = (job: InboundJob) => processInbound(job, deps());
const theUser = () => [...fake.users.values()][0]!;
/** Dá acesso premium ao usuário (plano Pro ativo). */
const grantPro = () =>
  Object.assign(theUser(), { plan: 'PRO', subscriptionStatus: 'ACTIVE', currentPeriodEnd: new Date('2026-12-30T00:00:00Z') });

/** Leva o usuário até a etapa indicada pelo caminho feliz. */
async function advanceTo(step: OnboardingStep) {
  const path: [OnboardingStep, InboundJob][] = [
    [OnboardingStep.AWAITING_TERMS, textJob('oi')],
    [OnboardingStep.AWAITING_NAME, textJob('ACEITO')],
    [OnboardingStep.AWAITING_FIRST_EXPENSE, textJob('Maria')],
    [OnboardingStep.AWAITING_WEEKLY_OPTIN, textJob('mercado 52,30')],
    [OnboardingStep.DONE, textJob('sim')],
  ];
  for (const [reached, job] of path) {
    await send(job);
    if (reached === step) break;
  }
  expect(theUser().onboardingStep).toBe(step);
  sent = [];
  for (const h of Object.values(handlers)) h.mockClear();
}

beforeEach(() => {
  fake = createFakeDb();
  sent = [];
  handlers = { text: vi.fn(async () => {}), audio: vi.fn(async () => {}), image: vi.fn(async () => {}), document: vi.fn(async () => {}) };
});

describe('usuário', () => {
  it('cria por phoneHash com telefone cifrado e atualiza lastInboundAt', async () => {
    await send(textJob('oi'));
    const u = theUser();
    expect(u.phoneHash).toBe(hashPhone(PHONE));
    expect(decrypt(u.phoneEnc)).toBe(PHONE);
    expect(u.lastInboundAt).toEqual(now);
    await send(textJob('oi de novo'));
    expect(fake.users.size).toBe(1);
  });
});

describe('onboarding', () => {
  it('caminho feliz completo', async () => {
    await send(textJob('oi'));
    expect(sent).toEqual([msg.welcome(terms, 'Maria')]);
    expect(sent[0]).toContain(terms.termsUrl);
    expect(sent[0]).toContain(terms.privacyUrl);
    expect(sent[0]).toContain('ACEITO');

    sent = [];
    await send(textJob('Aceito!'));
    expect(theUser()).toMatchObject({ termsVersion: '2026-12-01', termsAcceptedAt: now, onboardingStep: 'AWAITING_NAME' });
    expect(sent).toEqual([msg.askName]);

    sent = [];
    await send(textJob('  Ana   Paula '));
    expect(theUser()).toMatchObject({ name: 'Ana Paula', onboardingStep: 'AWAITING_FIRST_EXPENSE' });
    expect(sent).toEqual([msg.firstExpense('Ana Paula')]);

    sent = [];
    await send(textJob('mercado 52,30'));
    expect(handlers.text).toHaveBeenCalledOnce();
    expect(theUser().onboardingStep).toBe('AWAITING_WEEKLY_OPTIN');
    expect(sent).toEqual([msg.askWeeklyOptIn]);

    sent = [];
    await send(textJob('Sim'));
    expect(theUser()).toMatchObject({ onboardingStep: 'DONE', weeklySummaryOptIn: true, weeklySummaryOptInAt: now });
    expect(sent).toEqual([msg.doneOptIn]);
  });

  it('nada vai para a IA antes do aceite', async () => {
    await send(textJob('mercado 50'));
    for (const job of [textJob('mercado 50'), mediaJob('audio'), mediaJob('image'), mediaJob('document'), textJob('sim')]) {
      await send(job);
    }
    for (const h of Object.values(handlers)) expect(h).not.toHaveBeenCalled();
    expect(theUser().termsAcceptedAt).toBeNull();
    expect(sent.slice(1).every((t) => t === msg.termsReminder(terms))).toBe(true);
  });

  it('aceite só com ACEITO explícito', async () => {
    await advanceTo(OnboardingStep.AWAITING_TERMS);
    for (const t of ['sim', 'ok', 'aceito não', 'aceita']) await send(textJob(t));
    expect(theUser().termsAcceptedAt).toBeNull();
    await send(textJob('aceito.'));
    expect(theUser().termsAcceptedAt).toEqual(now);
  });

  it('nome inválido ou não-texto pede de novo', async () => {
    await advanceTo(OnboardingStep.AWAITING_NAME);
    await send(mediaJob('audio'));
    await send(textJob('https://spam.com'));
    await send(textJob('x'.repeat(61)));
    expect(sent).toEqual([msg.invalidName, msg.invalidName, msg.invalidName]);
    expect(theUser().onboardingStep).toBe('AWAITING_NAME');
  });

  it('PULAR o primeiro gasto vai para o opt-in sem chamar a IA', async () => {
    await advanceTo(OnboardingStep.AWAITING_FIRST_EXPENSE);
    await send(textJob('pular'));
    expect(handlers.text).not.toHaveBeenCalled();
    expect(theUser().onboardingStep).toBe('AWAITING_WEEKLY_OPTIN');
  });

  it('tipo não suportado no primeiro gasto não avança', async () => {
    await advanceTo(OnboardingStep.AWAITING_FIRST_EXPENSE);
    await send(mediaJob('sticker'));
    expect(sent).toEqual([msg.firstExpenseRetry]);
    expect(theUser().onboardingStep).toBe('AWAITING_FIRST_EXPENSE');
  });

  it('handler aguardando resposta (ex.: confirmar comprovante) não avança o onboarding', async () => {
    await advanceTo(OnboardingStep.AWAITING_FIRST_EXPENSE);
    grantPro();
    handlers.image.mockResolvedValueOnce({ awaitingReply: true });
    await send(mediaJob('image'));
    expect(theUser().onboardingStep).toBe('AWAITING_FIRST_EXPENSE');
    expect(sent).not.toContain(msg.askWeeklyOptIn);
  });

  it('primeiro gasto por áudio também avança', async () => {
    await advanceTo(OnboardingStep.AWAITING_FIRST_EXPENSE);
    grantPro();
    await send(mediaJob('audio'));
    expect(handlers.audio).toHaveBeenCalledOnce();
    expect(theUser().onboardingStep).toBe('AWAITING_WEEKLY_OPTIN');
  });

  it('opt-in: NÃO e resposta inválida', async () => {
    await advanceTo(OnboardingStep.AWAITING_WEEKLY_OPTIN);
    await send(textJob('talvez'));
    expect(sent).toEqual([msg.invalidOptIn]);
    await send(textJob('Não'));
    expect(theUser()).toMatchObject({ onboardingStep: 'DONE', weeklySummaryOptIn: false, weeklySummaryOptInAt: null });
    expect(sent.at(-1)).toBe(msg.doneOptOut);
  });

  it('mensagens concorrentes no primeiro contato mandam boas-vindas uma vez só', async () => {
    await Promise.all([send(textJob('oi')), send(textJob('olá'))]);
    expect(sent.filter((t) => t === msg.welcome(terms, 'Maria'))).toHaveLength(1);
  });
});

describe('ajuda', () => {
  it.each(['ajuda', 'Ajuda!', 'AJUDA', 'help', 'menu'])('"%s" mostra exemplos após o onboarding', async (t) => {
    await advanceTo(OnboardingStep.DONE);
    await send(textJob(t));
    expect(sent).toEqual([HELP_TEXT]);
    expect(handlers.text).not.toHaveBeenCalled();
  });

  it('no meio do onboarding mostra ajuda e relembra a etapa, sem avançar', async () => {
    await advanceTo(OnboardingStep.AWAITING_NAME);
    await send(textJob('ajuda'));
    expect(sent).toEqual([HELP_TEXT, msg.askNameAgain]);
    expect(theUser()).toMatchObject({ onboardingStep: 'AWAITING_NAME', name: 'Maria' });
  });

  it('antes do aceite também funciona e relembra os termos', async () => {
    await advanceTo(OnboardingStep.AWAITING_TERMS);
    await send(textJob('ajuda'));
    expect(sent).toEqual([HELP_TEXT, msg.termsReminder(terms)]);
  });

  it('primeiríssima mensagem "ajuda" recebe as boas-vindas', async () => {
    await send(textJob('ajuda'));
    expect(sent).toEqual([msg.welcome(terms, 'Maria')]);
  });
});

describe('após onboarding', () => {
  it.each(['text', 'audio', 'image', 'document'] as const)('despacha %s para o handler (Pro)', async (type) => {
    await advanceTo(OnboardingStep.DONE);
    grantPro();
    await send(type === 'text' ? textJob('uber 18') : mediaJob(type));
    expect(handlers[type]).toHaveBeenCalledOnce();
    expect(sent).toEqual([]);
  });

  it.each(['video', 'sticker', 'location', 'contacts', 'reaction'])('%s recebe fallback', async (type) => {
    await advanceTo(OnboardingStep.DONE);
    await send(mediaJob(type));
    expect(sent).toEqual([FALLBACK_TEXT]);
  });
});

describe('teto diário de IA', () => {
  it('acima do teto: avisa e não chama a IA; comandos seguem funcionando', async () => {
    await advanceTo(OnboardingStep.DONE);
    const overAiCap = vi.fn(async () => true);
    await processInbound(textJob('uber 18'), { ...deps(), overAiCap });
    expect(handlers.text).not.toHaveBeenCalled();
    expect(sent).toEqual([DAILY_CAP_TEXT]);
    await processInbound(textJob('ajuda'), { ...deps(), overAiCap });
    expect(sent[1]).toBe(HELP_TEXT);
  });

  it('abaixo do teto ou falha na checagem: segue para a IA', async () => {
    await advanceTo(OnboardingStep.DONE);
    await processInbound(textJob('uber 18'), { ...deps(), overAiCap: async () => false });
    await processInbound(textJob('uber 19'), { ...deps(), overAiCap: async () => Promise.reject(new Error('db')) });
    expect(handlers.text).toHaveBeenCalledTimes(2);
  });
});

describe('plano e assinatura', () => {
  it.each(['audio', 'image', 'document'] as const)('%s é bloqueado no gratuito com convite para o trial', async (type) => {
    await advanceTo(OnboardingStep.DONE);
    await send(mediaJob(type));
    expect(handlers[type]).not.toHaveBeenCalled();
    expect(sent).toEqual([premiumBlockedMessage(type, true)]);
  });

  it('texto continua liberado no gratuito', async () => {
    await advanceTo(OnboardingStep.DONE);
    await send(textJob('uber 18'));
    expect(handlers.text).toHaveBeenCalledOnce();
  });

  it('assinatura vencida há mais que a folga perde o acesso', async () => {
    await advanceTo(OnboardingStep.DONE);
    Object.assign(theUser(), { plan: 'PRO', subscriptionStatus: 'ACTIVE', currentPeriodEnd: new Date('2026-11-01T00:00:00Z') });
    await send(mediaJob('audio'));
    expect(handlers.audio).not.toHaveBeenCalled();
  });

  it('áudio bloqueado no primeiro gasto não avança o onboarding', async () => {
    await advanceTo(OnboardingStep.AWAITING_FIRST_EXPENSE);
    await send(mediaJob('audio'));
    expect(theUser().onboardingStep).toBe('AWAITING_FIRST_EXPENSE');
    expect(sent[0]).toContain('plano *Pro*');
  });

  it('"assinar" sem Stripe configurado responde indisponível e não vai à IA', async () => {
    await advanceTo(OnboardingStep.DONE);
    await send(textJob('Assinar'));
    expect(sent).toEqual([billingMsg.unavailable]);
    expect(handlers.text).not.toHaveBeenCalled();
  });

  it('comandos de assinatura não funcionam antes do aceite dos termos', async () => {
    await advanceTo(OnboardingStep.AWAITING_TERMS);
    await send(textJob('assinar'));
    expect(sent).toEqual([msg.termsReminder(terms)]);
  });
});

describe('comando "painel"', () => {
  it('manda o link mágico (só depois do aceite) sem chamar a IA', async () => {
    const createLoginLink = vi.fn(async () => 'https://app/entrar#t=abc');
    const withWeb = (job: InboundJob) => processInbound(job, { ...deps(), web: { createLoginLink } });
    await withWeb(textJob('oi'));
    sent = [];
    await withWeb(textJob('painel'));
    expect(createLoginLink).not.toHaveBeenCalled();

    await advanceTo(OnboardingStep.DONE);
    await withWeb(textJob('Painel'));
    expect(createLoginLink).toHaveBeenCalledOnce();
    expect(sent).toEqual([webMsg.link('https://app/entrar#t=abc')]);
    expect(handlers.text).not.toHaveBeenCalled();
  });

  it('limite de links vira mensagem amigável', async () => {
    await advanceTo(OnboardingStep.DONE);
    await processInbound(textJob('entrar'), { ...deps(), web: { createLoginLink: async () => Promise.reject(new TooManyLinksError()) } });
    expect(sent).toEqual([webMsg.tooMany]);
  });
});

describe('família no fluxo de mensagens', () => {
  const familyDeps = (hasFamilyAccess: boolean) => ({
    household: {} as never,
    scope: { hasAccessFamily: vi.fn(async () => hasFamilyAccess) } as never,
    notify: vi.fn(async () => {}),
  });

  it('membro gratuito usa recurso premium pelo plano Família de outro membro', async () => {
    await advanceTo(OnboardingStep.DONE);
    await processInbound(mediaJob('audio'), { ...deps(), family: familyDeps(true) });
    expect(handlers.audio).toHaveBeenCalledOnce();
  });

  it('sem acesso pela família, continua bloqueado', async () => {
    await advanceTo(OnboardingStep.DONE);
    await processInbound(mediaJob('audio'), { ...deps(), family: familyDeps(false) });
    expect(handlers.audio).not.toHaveBeenCalled();
  });
});
