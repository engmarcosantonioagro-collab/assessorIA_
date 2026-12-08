import type { User } from '@assessoria/db';
import { formatDay } from '../dates.js';
import { FamilyError, parseInviteCode, type HouseholdService } from './household.js';
import type { FamilyScope } from './scope.js';
import type { Recipient, SendResult } from '../whatsapp/send.js';

export type FamilyCommand = { kind: 'status' } | { kind: 'invite' } | { kind: 'leave' } | { kind: 'join'; body: string };

const STATUS = new Set(['familia', 'minha familia', 'membros', 'membros da familia']);
const INVITE = new Set(['convidar', 'convite', 'convidar familia', 'convidar para familia', 'adicionar membro']);
const LEAVE = new Set(['sair da familia', 'deixar a familia', 'sair familia']);

/** `cmd` = texto normalizado (`normalizeCommand`); `raw` = texto original (o código diferencia nada, mas mantém o formato). */
export function parseFamilyCommand(cmd: string, raw: string): FamilyCommand | null {
  const body = parseInviteCode(raw);
  if (body) return { kind: 'join', body };
  if (STATUS.has(cmd)) return { kind: 'status' };
  if (INVITE.has(cmd)) return { kind: 'invite' };
  if (LEAVE.has(cmd)) return { kind: 'leave' };
  return null;
}

const first = (name: string | null | undefined) => name?.trim().split(/\s+/)[0] || 'Alguém';

export const familyMsg = {
  invite: (code: string, until: string) =>
    `👨‍👩‍👧 Convite para a sua família:\n\n*${code}*\n\nEncaminhe para a pessoa e peça para ela me mandar esse código aqui no WhatsApp. ` +
    `Vale até ${until} e funciona uma vez só.\n\nNa família, cada um vê os lançamentos dos outros (menos os *privados*) e as metas são compartilhadas.`,
  joined: (ownerName: string | null) =>
    `✅ Você entrou na família de ${first(ownerName)}!\n\nAgora vocês veem os lançamentos uns dos outros e compartilham as metas. ` +
    'Para registrar algo só seu, diga que é *privado*, ex.: _presente 150 privado_.\nPara ver os membros, digite *família*.',
  memberJoined: (name: string | null) => `👋 ${first(name)} entrou na sua família.`,
  left: 'Você saiu da família. Seus lançamentos continuam com você e deixam de aparecer para os outros membros.',
  dissolved: 'Você saiu e a família foi encerrada (não havia outros membros).',
  memberLeft: (name: string | null) => `${first(name)} saiu da família.`,
  newOwner: (name: string | null) => `${first(name)} saiu da família e agora *você* é quem administra: convites e metas ficam com você.`,
  status: (members: { name: string | null; isOwner: boolean; isMe: boolean }[]) =>
    '👨‍👩‍👧 *Sua família*\n' +
    members.map((m) => `• ${m.name ?? 'Sem nome'}${m.isMe ? ' (você)' : ''}${m.isOwner ? ' — administra' : ''}`).join('\n') +
    '\n\nLançamentos *privados* não aparecem para os outros. Comandos: *convidar* (quem administra), *sair da família*.',
  noFamily:
    'Você ainda não está em uma família. Com o plano *Família*, digite *convidar* para gerar um código e chamar até 4 pessoas.\n' +
    'Recebeu um código? Mande ele aqui, ex.: _FAM-ABCD2345_.',
  error: (code: FamilyError['code']) =>
    ({
      needs_family_plan: 'Convidar pessoas é um recurso do plano *Família*. Para assinar, digite *assinar*.',
      not_owner: 'Só quem administra a família pode convidar. Peça para essa pessoa digitar *convidar*.',
      full: 'A família já está completa (máximo de 5 pessoas).',
      too_many_invites: 'Já existem vários convites abertos. Use um deles ou espere expirarem (48 h).',
      invalid_code: 'Esse código de convite não é válido: pode ter expirado ou já ter sido usado. Peça um novo para quem administra a família.',
      already_member: 'Você já está em uma família. Para entrar em outra, digite *sair da família* primeiro.',
      not_member: 'Você não está em uma família.',
    })[code],
};

export interface FamilyCommandDeps {
  household: HouseholdService;
  scope: FamilyScope;
  /** Avisos aos outros membros (melhor esforço: fora da janela de 24h não chegam). */
  notify: (userId: string, text: string) => Promise<void>;
  now?: () => Date;
}

export async function runFamilyCommand(u: User, cmd: FamilyCommand, deps: FamilyCommandDeps): Promise<string> {
  try {
    switch (cmd.kind) {
      case 'status': {
        const members = await deps.scope.members(u);
        if (!members.length) return familyMsg.noFamily;
        return familyMsg.status(members.map((m) => ({ ...m, isMe: m.id === u.id })));
      }
      case 'invite': {
        const { code, expiresAt } = await deps.household.createInvite(u);
        return familyMsg.invite(code, formatDay(expiresAt, u.timezone));
      }
      case 'join': {
        const { householdId, ownerId } = await deps.household.join(u, cmd.body);
        const members = await deps.scope.members({ id: u.id, householdId });
        await deps.notify(ownerId, familyMsg.memberJoined(u.name));
        return familyMsg.joined(members.find((m) => m.id === ownerId)?.name ?? null);
      }
      case 'leave': {
        const res = await deps.household.leave(u);
        if (res.dissolved) return familyMsg.dissolved;
        for (const id of res.remainingIds) {
          await deps.notify(id, id === res.newOwnerId ? familyMsg.newOwner(u.name) : familyMsg.memberLeft(u.name));
        }
        return familyMsg.left;
      }
    }
  } catch (err) {
    if (err instanceof FamilyError) return familyMsg.error(err.code);
    throw err;
  }
}

export type FamilyNotifier = (u: Recipient, text: string) => Promise<SendResult>;
