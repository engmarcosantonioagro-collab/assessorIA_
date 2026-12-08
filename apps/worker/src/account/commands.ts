import type { User } from '@assessoria/db';
import { randomInt } from 'node:crypto';
import { PLAN_LABEL } from '../billing/access.js';
import { normalizeCommand } from '../inbound/text.js';
import type { Recipient, SendResult } from '../whatsapp/send.js';
import { AccountDeletionError, deleteAccount, type DeleteDeps } from './delete.js';
import { buildExport, type DocumentFile, type ExportDb } from './export.js';
import type { AccountStore } from './store.js';

export type AccountCommand = { kind: 'export' } | { kind: 'delete' };

const EXPORT = new Set(['meus dados', 'exportar dados', 'exportar meus dados', 'baixar meus dados', 'baixar dados', 'exportar']);
const DELETE = new Set(['excluir conta', 'excluir minha conta', 'apagar conta', 'apagar minha conta', 'deletar conta', 'deletar minha conta', 'apagar meus dados', 'excluir meus dados']);
const CANCEL = new Set(['nao', 'n', 'cancelar', 'cancela', 'desistir', 'desisto', 'parar']);

export function parseAccountCommand(cmd: string): AccountCommand | null {
  if (EXPORT.has(cmd)) return { kind: 'export' };
  if (DELETE.has(cmd)) return { kind: 'delete' };
  return null;
}

const first = (u: Pick<User, 'name'>) => u.name?.trim().split(/\s+/)[0] ?? '';

export const accountMsg = {
  exportStarted: '📦 Preparando seus dados…',
  exportDone: (c: { gastos: number; receitas: number }) =>
    `Pronto! Mandei dois arquivos: o *JSON* com todos os seus dados e o *CSV* com ${c.gastos} gastos e ${c.receitas} receitas para abrir em planilha.\n` +
    'Guarde em local seguro: eles têm suas informações financeiras.',
  exportCooldown: 'Você acabou de pedir seus dados. Aguarde alguns minutos para pedir de novo. 🙏',
  exportError: 'Não consegui gerar seus dados agora. Tente de novo em instantes. 🙏',
  deleteWarning: (u: User, ctx: { subscription: boolean; family: 'owner' | 'member' | null }) =>
    [
      '⚠️ *Excluir conta*',
      'Isso apaga *de forma definitiva* todos os seus lançamentos, metas, recorrentes e o acesso ao painel. Não dá para desfazer.',
      ctx.subscription &&
        `Sua assinatura *${PLAN_LABEL[u.plan]}* será cancelada na hora, sem novas cobranças (o período já pago não é reembolsado).`,
      ctx.family === 'owner' &&
        'Você sairá da família: a administração passa para o membro mais antigo' +
          (u.plan === 'FAMILY' ? ', e os membros perdem o acesso premium do seu plano Família.' : '.'),
      ctx.family === 'member' && 'Você sairá da família; seus lançamentos deixam de aparecer para os outros membros.',
      'Se quiser uma cópia antes, digite *meus dados*.',
      'Para continuar, responda *EXCLUIR*. Qualquer outra mensagem cancela.',
    ]
      .filter(Boolean)
      .join('\n\n'),
  deleteCode: (code: string) => `Última confirmação: digite *${code}* para excluir sua conta agora.\nO código vale por 10 minutos. Qualquer outra mensagem cancela.`,
  deleteCancelled: 'Ok, exclusão cancelada. Sua conta continua ativa. ✅',
  deleted: (u: User, r: { subscriptionCanceled: boolean }) =>
    `Sua conta foi excluída e seus dados foram apagados${first(u) ? `, ${first(u)}` : ''}.` +
    (r.subscriptionCanceled ? ' A assinatura foi cancelada e não haverá novas cobranças.' : '') +
    '\nObrigado por ter usado a assessoria. Se quiser voltar, é só mandar um oi. 👋',
  deleteBillingUnavailable:
    'Não consegui cancelar sua assinatura agora, então *não* excluí a conta (para você não continuar sendo cobrado). Tente de novo mais tarde. 🙏',
  deleteError: 'Algo deu errado e sua conta *não* foi excluída. Tente de novo em instantes. 🙏',
};

export interface AccountDeps extends Omit<DeleteDeps, 'db'> {
  db: DeleteDeps['db'] & ExportDb;
  store: AccountStore;
  sendDocument: (u: Recipient, doc: DocumentFile) => Promise<SendResult>;
  /** Código da 2ª confirmação (injetável nos testes). */
  generateCode?: () => string;
}

/**
 * Comandos de conta ("meus dados", "excluir conta") e as respostas da exclusão em andamento.
 * Retorna true se a mensagem foi consumida; false para seguir o fluxo normal (ex.: exclusão cancelada
 * por uma mensagem qualquer, que ainda deve ser atendida).
 */
export async function handleAccountMessage(
  user: User,
  body: string | null,
  deps: AccountDeps,
  send: (text: string) => Promise<unknown>,
): Promise<boolean> {
  const cmdText = body === null ? null : normalizeCommand(body);
  const command = cmdText === null ? null : parseAccountCommand(cmdText);
  const pending = await deps.store.getDeletion(user.id);

  if (pending) {
    if (command?.kind === 'delete') {
      // Repetiu o pedido: reenviar a etapa atual.
      await send(pending.stage === 'confirm1' ? await warning(user, deps) : accountMsg.deleteCode(pending.code!));
      return true;
    }
    if (pending.stage === 'confirm1' && cmdText === 'excluir') {
      const code = deps.generateCode?.() ?? String(randomInt(1000, 10000));
      await deps.store.setDeletion(user.id, { stage: 'confirm2', code });
      await send(accountMsg.deleteCode(code));
      return true;
    }
    if (pending.stage === 'confirm2' && (cmdText === pending.code || cmdText === `excluir ${pending.code}`)) {
      await deps.store.clearDeletion(user.id);
      await runDeletion(user, deps, send);
      return true;
    }
    await deps.store.clearDeletion(user.id);
    await send(accountMsg.deleteCancelled);
    if (cmdText !== null && (CANCEL.has(cmdText) || cmdText === 'excluir')) return true;
    // Outra mensagem: cancela e segue o fluxo normal com ela.
  }

  if (command?.kind === 'delete') {
    await deps.store.setDeletion(user.id, { stage: 'confirm1' });
    await send(await warning(user, deps));
    return true;
  }
  if (command?.kind === 'export') {
    await runExport(user, deps, send);
    return true;
  }
  return false;
}

async function warning(user: User, deps: AccountDeps): Promise<string> {
  const subscription = !!user.stripeSubscriptionId && ['TRIALING', 'ACTIVE', 'PAST_DUE', 'UNPAID', 'PAUSED', 'INCOMPLETE'].includes(user.subscriptionStatus);
  let family: 'owner' | 'member' | null = null;
  if (user.householdId) {
    const hh = await deps.db.household.findFirst({ where: { id: user.householdId, deletedAt: null } });
    if (hh) family = hh.ownerId === user.id ? 'owner' : 'member';
  }
  return accountMsg.deleteWarning(user, { subscription, family });
}

async function runExport(user: User, deps: AccountDeps, send: (text: string) => Promise<unknown>) {
  if (!(await deps.store.claimExport(user.id))) {
    await send(accountMsg.exportCooldown);
    return;
  }
  try {
    await send(accountMsg.exportStarted);
    const { json, csv, counts } = await buildExport(deps.db, user.id, deps.now?.() ?? new Date());
    for (const doc of [json, csv]) {
      const res = await deps.sendDocument(user, doc);
      if (!res.ok) throw new Error(`envio do documento falhou: ${res.reason}`);
    }
    await send(accountMsg.exportDone(counts));
    deps.log?.info({ userId: user.id }, 'conta: dados exportados');
  } catch (err) {
    await deps.store.releaseExport(user.id);
    deps.log?.warn({ userId: user.id, err: (err as Error).message }, 'conta: falha na exportação');
    await send(accountMsg.exportError);
  }
}

async function runDeletion(user: User, deps: AccountDeps, send: (text: string) => Promise<unknown>) {
  try {
    const result = await deleteAccount(user.id, deps);
    // O usuário já não existe no banco; o objeto em memória ainda tem o destinatário.
    await send(accountMsg.deleted(user, result));
  } catch (err) {
    if (!(err instanceof AccountDeletionError)) deps.log?.warn({ userId: user.id, err: (err as Error).message }, 'conta: falha na exclusão');
    await send(err instanceof AccountDeletionError && err.code !== 'not_found' ? accountMsg.deleteBillingUnavailable : accountMsg.deleteError);
  }
}
