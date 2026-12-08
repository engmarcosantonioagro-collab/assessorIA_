import { OnboardingStep, type PrismaClient, type User } from '@assessoria/db';
import { isSupportedType } from '../inbound/handlers.js';
import { getTextBody, isNo, isYes, normalizeCommand } from '../inbound/text.js';
import type { InboundJob } from '../whatsapp/payload.js';
import type { Recipient, SendResult } from '../whatsapp/send.js';
import { msg, type TermsConfig } from './messages.js';

export interface OnboardingDeps {
  db: Pick<PrismaClient, 'user'>;
  sendText: (u: Recipient, text: string) => Promise<SendResult>;
  terms: TermsConfig;
  now: Date;
}

/**
 * - `consumed`: a mensagem foi tratada pelo onboarding; não processar mais nada.
 * - `pass`: o usuário já aceitou os termos e a mensagem deve seguir para os handlers (IA).
 *   `after` é chamado depois dos handlers (para avançar a etapa).
 */
export type OnboardingOutcome =
  | { kind: 'consumed' }
  | { kind: 'pass'; after?: () => Promise<void> };

const ACCEPT = new Set(['aceito', 'eu aceito', 'aceito os termos']);
const SKIP = new Set(['pular', 'pula', 'depois']);
const MAX_NAME = 60;

export function hasAcceptedTerms(user: Pick<User, 'termsAcceptedAt'>): boolean {
  return user.termsAcceptedAt !== null;
}

/**
 * Transição atômica de etapa: só atualiza se o usuário ainda estiver em `from`.
 * Evita mensagens duplicadas quando dois jobs do mesmo usuário rodam em paralelo.
 */
async function transition(
  db: OnboardingDeps['db'],
  user: User,
  from: OnboardingStep,
  data: Parameters<PrismaClient['user']['updateMany']>[0]['data'],
): Promise<boolean> {
  const { count } = await db.user.updateMany({ where: { id: user.id, onboardingStep: from }, data });
  return count === 1;
}

export async function runOnboarding(user: User, job: InboundJob, deps: OnboardingDeps): Promise<OnboardingOutcome> {
  const { db, sendText, terms, now } = deps;
  const text = getTextBody(job);
  const cmd = text === null ? null : normalizeCommand(text);

  switch (user.onboardingStep) {
    case OnboardingStep.NEW: {
      if (await transition(db, user, OnboardingStep.NEW, { onboardingStep: OnboardingStep.AWAITING_TERMS })) {
        await sendText(user, msg.welcome(terms, user.name));
      }
      return { kind: 'consumed' };
    }

    case OnboardingStep.AWAITING_TERMS: {
      if (cmd !== null && ACCEPT.has(cmd)) {
        const ok = await transition(db, user, OnboardingStep.AWAITING_TERMS, {
          onboardingStep: OnboardingStep.AWAITING_NAME,
          termsVersion: terms.version,
          termsAcceptedAt: now,
        });
        if (ok) await sendText(user, msg.askName);
      } else {
        await sendText(user, msg.termsReminder(terms));
      }
      return { kind: 'consumed' };
    }

    case OnboardingStep.AWAITING_NAME: {
      const name = text === null ? null : parseName(text);
      if (name === null) {
        await sendText(user, msg.invalidName);
        return { kind: 'consumed' };
      }
      if (
        await transition(db, user, OnboardingStep.AWAITING_NAME, {
          name,
          onboardingStep: OnboardingStep.AWAITING_FIRST_EXPENSE,
        })
      ) {
        await sendText(user, msg.firstExpense(name));
      }
      return { kind: 'consumed' };
    }

    case OnboardingStep.AWAITING_FIRST_EXPENSE: {
      const advance = async () => {
        if (
          await transition(db, user, OnboardingStep.AWAITING_FIRST_EXPENSE, {
            onboardingStep: OnboardingStep.AWAITING_WEEKLY_OPTIN,
          })
        ) {
          await sendText(user, msg.askWeeklyOptIn);
        }
      };
      if (cmd !== null && SKIP.has(cmd)) {
        await advance();
        return { kind: 'consumed' };
      }
      if (!isSupportedType(job.type)) {
        await sendText(user, msg.firstExpenseRetry);
        return { kind: 'consumed' };
      }
      // Termos já aceitos: o gasto segue para os handlers normais; depois perguntamos o opt-in.
      return { kind: 'pass', after: advance };
    }

    case OnboardingStep.AWAITING_WEEKLY_OPTIN: {
      const optIn = cmd !== null && isYes(cmd) ? true : cmd !== null && isNo(cmd) ? false : null;
      if (optIn === null) {
        await sendText(user, msg.invalidOptIn);
        return { kind: 'consumed' };
      }
      if (
        await transition(db, user, OnboardingStep.AWAITING_WEEKLY_OPTIN, {
          onboardingStep: OnboardingStep.DONE,
          weeklySummaryOptIn: optIn,
          weeklySummaryOptInAt: optIn ? now : null,
        })
      ) {
        await sendText(user, optIn ? msg.doneOptIn : msg.doneOptOut);
      }
      return { kind: 'consumed' };
    }

    case OnboardingStep.DONE:
      return { kind: 'pass' };
  }
}

/** Mensagem curta que lembra o usuário da etapa atual (usada depois do "ajuda" no meio do onboarding). */
export function stepPrompt(user: User, terms: TermsConfig): string | null {
  switch (user.onboardingStep) {
    case OnboardingStep.NEW:
    case OnboardingStep.AWAITING_TERMS:
      return msg.termsReminder(terms);
    case OnboardingStep.AWAITING_NAME:
      return msg.askNameAgain;
    case OnboardingStep.AWAITING_FIRST_EXPENSE:
      return msg.firstExpenseRetry;
    case OnboardingStep.AWAITING_WEEKLY_OPTIN:
      return msg.askWeeklyOptIn;
    case OnboardingStep.DONE:
      return null;
  }
}

export function parseName(text: string): string | null {
  const name = text.replace(/\s+/g, ' ').trim();
  if (name.length === 0 || name.length > MAX_NAME) return null;
  // Precisa ter ao menos uma letra; sem links nem números longos.
  if (!/\p{L}/u.test(name) || /https?:\/\/|\d{3,}/i.test(name)) return null;
  return name;
}
