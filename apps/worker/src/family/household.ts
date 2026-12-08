import { createHash, randomInt } from 'node:crypto';
import type { PrismaClient, User } from '@assessoria/db';
import { hasAccess } from '../billing/access.js';

export const MAX_MEMBERS = 5;
export const INVITE_TTL_MS = 48 * 60 * 60 * 1000;
export const MAX_OPEN_INVITES = 5;
/** Sem I, L, O, 0 e 1 (confundem ao digitar). */
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LEN = 8;

export type HouseholdDb = Pick<PrismaClient, 'user' | 'household' | 'householdInvite' | 'goal' | '$transaction'>;
type Tx = Pick<PrismaClient, 'user' | 'household' | 'householdInvite' | 'goal'>;

export type FamilyErrorCode = 'needs_family_plan' | 'not_owner' | 'full' | 'too_many_invites' | 'invalid_code' | 'already_member' | 'not_member';

export class FamilyError extends Error {
  constructor(public readonly code: FamilyErrorCode) {
    super(code);
    this.name = 'FamilyError';
  }
}

export function hashInviteCode(body: string): string {
  return createHash('sha256').update(`household-invite:${body}`).digest('hex');
}

export function generateInviteCode(): { code: string; body: string } {
  let body = '';
  for (let i = 0; i < CODE_LEN; i++) body += ALPHABET[randomInt(ALPHABET.length)];
  return { code: `FAM-${body}`, body };
}

/** Extrai o código de um texto como "FAM-ABCD2345" (o prefixo é obrigatório, para não confundir com palavras). */
export function parseInviteCode(text: string): string | null {
  const m = /^\s*(?:entrar\s+na\s+fam[ií]lia\s+)?FAM[-\s]?([A-Za-z2-9]{8})\s*$/i.exec(text);
  if (!m) return null;
  const body = m[1]!.toUpperCase();
  return [...body].every((c) => ALPHABET.includes(c)) ? body : null;
}

const MEMBER_ORDER = { householdJoinedAt: 'asc' } as const;

export function createHouseholdService(db: HouseholdDb, opts: { now?: () => Date } = {}) {
  const now = () => opts.now?.() ?? new Date();

  async function familyPlanActive(members: Pick<User, 'plan' | 'subscriptionStatus' | 'trialEndsAt' | 'currentPeriodEnd'>[], at: Date) {
    return members.some((m) => m.plan === 'FAMILY' && hasAccess(m, at));
  }

  return {
    /**
     * Gera um convite. Sem família, cria uma (o usuário vira dono). Só o dono convida, e só com
     * plano Família ativo em algum membro.
     */
    async createInvite(u: User): Promise<{ code: string; expiresAt: Date }> {
      const at = now();
      let householdId = u.householdId;
      if (householdId) {
        const hh = await db.household.findFirst({ where: { id: householdId, deletedAt: null } });
        if (!hh) throw new FamilyError('not_member');
        if (hh.ownerId !== u.id) throw new FamilyError('not_owner');
        const members = await db.user.findMany({ where: { householdId } });
        if (!(await familyPlanActive(members, at))) throw new FamilyError('needs_family_plan');
        if (members.length >= MAX_MEMBERS) throw new FamilyError('full');
        const open = await db.householdInvite.count({ where: { householdId, usedAt: null, expiresAt: { gt: at } } });
        if (open >= MAX_OPEN_INVITES) throw new FamilyError('too_many_invites');
      } else {
        if (!(await familyPlanActive([u], at))) throw new FamilyError('needs_family_plan');
        householdId = await db.$transaction(async (tx: Tx) => {
          const hh = await tx.household.create({ data: { ownerId: u.id } });
          const { count } = await tx.user.updateMany({ where: { id: u.id, householdId: null }, data: { householdId: hh.id, householdJoinedAt: at } });
          if (count === 0) throw new FamilyError('already_member');
          return hh.id;
        });
      }
      const { code, body } = generateInviteCode();
      const expiresAt = new Date(at.getTime() + INVITE_TTL_MS);
      await db.householdInvite.create({ data: { householdId, codeHash: hashInviteCode(body), createdById: u.id, expiresAt, createdAt: at } });
      return { code, expiresAt };
    },

    /** Entra com um código. Uso único: o convite é consumido atomicamente (e devolvido se a entrada falhar). */
    async join(u: User, body: string): Promise<{ householdId: string; ownerId: string }> {
      if (u.householdId) throw new FamilyError('already_member');
      const at = now();
      return db.$transaction(async (tx: Tx) => {
        const codeHash = hashInviteCode(body);
        const { count } = await tx.householdInvite.updateMany({
          where: { codeHash, usedAt: null, expiresAt: { gt: at } },
          data: { usedAt: at, usedById: u.id },
        });
        if (count === 0) throw new FamilyError('invalid_code');
        const invite = await tx.householdInvite.findUnique({ where: { codeHash } });
        const hh = invite && (await tx.household.findFirst({ where: { id: invite.householdId, deletedAt: null } }));
        if (!hh) throw new FamilyError('invalid_code');
        const members = await tx.user.count({ where: { householdId: hh.id } });
        if (members >= MAX_MEMBERS) throw new FamilyError('full');
        const joined = await tx.user.updateMany({ where: { id: u.id, householdId: null }, data: { householdId: hh.id, householdJoinedAt: at } });
        if (joined.count === 0) throw new FamilyError('already_member');
        return { householdId: hh.id, ownerId: hh.ownerId };
      });
    },

    /**
     * Sai da família. Se era o dono, a posse (e as metas da família) passam ao membro mais antigo.
     * Se era o último, a família é encerrada e os convites abertos expiram.
     */
    async leave(u: User): Promise<{ newOwnerId: string | null; dissolved: boolean; remainingIds: string[] }> {
      if (!u.householdId) throw new FamilyError('not_member');
      const householdId = u.householdId;
      const at = now();
      return db.$transaction(async (tx: Tx) => {
        const hh = await tx.household.findFirst({ where: { id: householdId, deletedAt: null } });
        const { count } = await tx.user.updateMany({ where: { id: u.id, householdId }, data: { householdId: null, householdJoinedAt: null } });
        if (!hh || count === 0) throw new FamilyError('not_member');

        const remaining = await tx.user.findMany({ where: { householdId }, orderBy: MEMBER_ORDER });
        if (remaining.length === 0) {
          await tx.household.update({ where: { id: householdId }, data: { deletedAt: at } });
          await tx.householdInvite.updateMany({ where: { householdId, usedAt: null }, data: { expiresAt: at } });
          return { newOwnerId: null, dissolved: true, remainingIds: [] };
        }
        let newOwnerId: string | null = null;
        if (hh.ownerId === u.id) {
          newOwnerId = remaining[0]!.id;
          await tx.household.update({ where: { id: householdId }, data: { ownerId: newOwnerId } });
          // As metas são da família: acompanham a posse.
          await tx.goal.updateMany({ where: { userId: u.id, deletedAt: null }, data: { userId: newOwnerId } });
          // Convites abertos eram do dono que saiu.
          await tx.householdInvite.updateMany({ where: { householdId, usedAt: null }, data: { expiresAt: at } });
        }
        return { newOwnerId, dissolved: false, remainingIds: remaining.map((m) => m.id) };
      });
    },
  };
}

export type HouseholdService = ReturnType<typeof createHouseholdService>;
