import { OnboardingStep, type PrismaClient, type User } from '@assessoria/db';
import { encrypt, hashPhone } from '../crypto.js';
import { hasAccess, isTrialEligible, PREMIUM_MESSAGE_TYPES, premiumBlockedMessage } from '../billing/access.js';
import { parseBillingCommand, runBillingCommand } from '../billing/commands.js';
import { parseSummaryCommand, runSummaryCommand } from './summary-commands.js';
import { parseFamilyCommand, runFamilyCommand, type FamilyCommandDeps } from '../family/commands.js';
import { handleAccountMessage, type AccountDeps } from '../account/commands.js';
import { isWebCommand, TooManyLinksError, webMsg } from '../web/auth.js';
import type { BillingDeps } from '../billing/stripe.js';
import { HELP_TEXT, type TermsConfig } from '../onboarding/messages.js';
import { hasAcceptedTerms, runOnboarding, stepPrompt } from '../onboarding/onboarding.js';
import type { InboundJob } from '../whatsapp/payload.js';
import type { Recipient, SendResult } from '../whatsapp/send.js';
import { defaultHandlers, isSupportedType, type Handler, type SupportedType } from './handlers.js';
import { getTextBody, normalizeCommand } from './text.js';

export const DAILY_CAP_TEXT =
  'Você chegou ao limite diário de uso da assistente por hoje. 😅\n' +
  'Amanhã tudo volta ao normal. Comandos como *painel*, *meus dados* e *ajuda* continuam funcionando.';

export const FALLBACK_TEXT =
  'Ainda não consigo entender esse tipo de mensagem. 😅\n' +
  'Me mande um *texto*, *áudio*, *foto* do comprovante ou o *extrato* (OFX/CSV).';

const HELP_COMMANDS = new Set(['ajuda', 'help', 'menu', 'comandos', '?']);

export function isHelpCommand(job: InboundJob): boolean {
  const text = getTextBody(job);
  return text !== null && HELP_COMMANDS.has(normalizeCommand(text));
}

export interface ProcessDeps {
  db: Pick<PrismaClient, 'user'>;
  sendText: (u: Recipient, text: string) => Promise<SendResult>;
  terms: TermsConfig;
  /** Sem Stripe configurado, comandos de assinatura respondem "indisponível". */
  billing?: BillingDeps;
  handlers?: Record<SupportedType, Handler>;
  now?: () => Date;
  log?: { info: (obj: object, msg: string) => void; warn: (obj: object, msg: string) => void };
  /** Link mágico do painel web (comando "painel"). */
  web?: { createLoginLink: (u: User) => Promise<string> };
  /** Família: comandos (convidar/código/sair/família) e acesso premium compartilhado. */
  family?: FamilyCommandDeps;
  /** "meus dados" (exportação) e "excluir conta" (com confirmação dupla). */
  account?: AccountDeps;
  /** Teto diário de custo de IA por usuário: true = passou (a mensagem não vai para a IA). Falha = segue. */
  overAiCap?: (u: User) => Promise<boolean>;
}

/** Busca ou cria o usuário pelo phoneHash e atualiza lastInboundAt. */
export async function upsertUserFromInbound(
  db: Pick<PrismaClient, 'user'>,
  job: InboundJob,
  now: Date,
): Promise<User> {
  const phoneHash = hashPhone(job.from);
  return db.user.upsert({
    where: { phoneHash },
    create: {
      phoneHash,
      phoneEnc: encrypt(job.from),
      name: job.profileName ?? null,
      lastInboundAt: now,
    },
    update: { lastInboundAt: now },
  });
}

export async function processInbound(job: InboundJob, deps: ProcessDeps): Promise<void> {
  const now = deps.now?.() ?? new Date();
  const user = await upsertUserFromInbound(deps.db, job, now);
  deps.log?.info({ userId: user.id, type: job.type, step: user.onboardingStep }, 'inbound: mensagem recebida');

  const send = async (text: string) => {
    const res = await deps.sendText(user, text);
    if (!res.ok) deps.log?.warn({ userId: user.id, reason: res.reason }, 'inbound: falha ao enviar');
  };
  const sendText = async (u: Recipient, text: string) => {
    const res = await deps.sendText(u, text);
    if (!res.ok) deps.log?.warn({ userId: user.id, reason: res.reason }, 'inbound: falha ao enviar');
    return res;
  };

  // "ajuda" funciona em qualquer etapa (exceto o primeiríssimo contato, que recebe as boas-vindas).
  if (user.onboardingStep !== OnboardingStep.NEW && isHelpCommand(job)) {
    await send(HELP_TEXT);
    const prompt = stepPrompt(user, deps.terms);
    if (prompt) await send(prompt);
    return;
  }

  // Direitos do titular (LGPD): exportar e excluir funcionam em qualquer etapa depois do primeiro contato.
  // Vem antes de tudo para que a resposta a uma exclusão em andamento não vá para outro fluxo.
  if (deps.account && user.onboardingStep !== OnboardingStep.NEW) {
    if (await handleAccountMessage(user, getTextBody(job), deps.account, send)) return;
  }

  // Comandos de assinatura ("assinar", "assinatura"): só depois do aceite dos termos.
  if (hasAcceptedTerms(user)) {
    const body = getTextBody(job);
    const command = body === null ? null : parseBillingCommand(normalizeCommand(body));
    if (command) {
      await send(await runBillingCommand(user, command, deps.billing, now));
      return;
    }
    if (deps.web && body !== null && isWebCommand(normalizeCommand(body))) {
      let reply: string;
      try {
        reply = webMsg.link(await deps.web.createLoginLink(user));
      } catch (err) {
        if (!(err instanceof TooManyLinksError)) deps.log?.warn({ userId: user.id, err: (err as Error).message }, 'web: falha ao gerar link');
        reply = err instanceof TooManyLinksError ? webMsg.tooMany : webMsg.error;
      }
      await send(reply);
      return;
    }
    const familyCmd = deps.family && body !== null ? parseFamilyCommand(normalizeCommand(body), body) : null;
    if (familyCmd && deps.family) {
      await send(await runFamilyCommand(user, familyCmd, deps.family));
      return;
    }
    const summaryCmd = body === null ? null : parseSummaryCommand(normalizeCommand(body));
    if (summaryCmd) {
      await send(await runSummaryCommand(user, summaryCmd, deps.db, now));
      return;
    }
  }

  const outcome = await runOnboarding(user, job, { db: deps.db, sendText, terms: deps.terms, now });
  if (outcome.kind === 'consumed') return;

  // Garantia extra: nada chega aos handlers (IA) sem aceite dos termos.
  if (!hasAcceptedTerms(user)) {
    deps.log?.warn({ userId: user.id, step: user.onboardingStep }, 'inbound: bloqueado sem aceite dos termos');
    return;
  }

  // Áudio, foto e extrato são premium. No onboarding, a etapa não avança (espera um texto).
  const premium = deps.family ? await deps.family.scope.hasAccessFamily(user, now) : hasAccess(user, now);
  if (PREMIUM_MESSAGE_TYPES.has(job.type) && !premium) {
    await send(premiumBlockedMessage(job.type, isTrialEligible(user)));
    return;
  }

  if (!isSupportedType(job.type)) {
    await send(FALLBACK_TEXT);
    return;
  }

  // Teto diário de IA (custo). Se a checagem falhar, não bloqueia o usuário.
  if (deps.overAiCap) {
    const over = await deps.overAiCap(user).catch((err: Error) => {
      deps.log?.warn({ userId: user.id, err: err.message }, 'inbound: falha ao checar teto de IA');
      return false;
    });
    if (over) {
      await send(DAILY_CAP_TEXT);
      return;
    }
  }

  const handlers = deps.handlers ?? defaultHandlers;
  const result = await handlers[job.type]({ user, job });
  // Se o handler fez uma pergunta (ex.: confirmar comprovante), o onboarding espera a resposta.
  if (!result?.awaitingReply) await outcome.after?.();
}
