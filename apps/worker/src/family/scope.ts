import type { Prisma, PrismaClient, User } from '@assessoria/db';
import { hasAccess } from '../billing/access.js';

export type FamilyDb = Pick<PrismaClient, 'user' | 'household'>;

type ScopeUser = Pick<User, 'id' | 'householdId'>;

export interface Member {
  id: string;
  name: string | null;
  isOwner: boolean;
}

/**
 * Quem vê o quê numa família:
 * - lançamentos: os meus (inclusive privados) + os NÃO privados dos outros membros;
 * - metas: são da família (gravadas no dono, `budgetOwnerId`) e somam os gastos não privados
 *   de todos os membros — inclusive os meus privados ficam de fora, para todos verem o mesmo número;
 * - quem usa sozinho: só os próprios dados, como sempre.
 * Edição e exclusão continuam restritas ao autor (filtro por `userId` nas próprias rotas/tools).
 */
export interface FamilyScope {
  memberIds(u: ScopeUser): Promise<string[]>;
  members(u: ScopeUser): Promise<Member[]>;
  visibleExpenses(u: ScopeUser): Promise<Prisma.ExpenseWhereInput>;
  visibleIncomes(u: ScopeUser): Promise<Prisma.IncomeWhereInput>;
  /** Gastos que contam para as metas (família: não privados de todos; sozinho: todos os meus). */
  goalExpenses(u: ScopeUser): Promise<Prisma.ExpenseWhereInput>;
  /** Dono das metas: o dono da família, ou o próprio usuário. */
  budgetOwnerId(u: ScopeUser): Promise<string>;
  /** Acesso premium: o próprio plano, ou algum membro com plano Família ativo. */
  hasAccessFamily(u: ScopeUser & Parameters<typeof hasAccess>[0], now: Date): Promise<boolean>;
}

const MEMBER_SELECT = {
  id: true,
  name: true,
  plan: true,
  subscriptionStatus: true,
  trialEndsAt: true,
  currentPeriodEnd: true,
  householdJoinedAt: true,
} as const;

export function familyScope(db: FamilyDb): FamilyScope {
  async function household(u: ScopeUser) {
    if (!u.householdId) return null;
    const [hh, users] = await Promise.all([
      db.household.findFirst({ where: { id: u.householdId, deletedAt: null } }),
      db.user.findMany({ where: { householdId: u.householdId }, select: MEMBER_SELECT, orderBy: { householdJoinedAt: 'asc' } }),
    ]);
    // Garante que o próprio usuário ainda é membro (ex.: saiu em outra requisição).
    if (!hh || !users.some((m) => m.id === u.id)) return null;
    return { hh, users };
  }

  const scope: FamilyScope = {
    async memberIds(u) {
      const h = await household(u);
      return h ? h.users.map((m) => m.id) : [u.id];
    },
    async members(u) {
      const h = await household(u);
      if (!h) return [];
      return h.users.map((m) => ({ id: m.id, name: m.name, isOwner: m.id === h.hh.ownerId }));
    },
    async visibleExpenses(u) {
      const others = (await scope.memberIds(u)).filter((id) => id !== u.id);
      if (!others.length) return { userId: u.id, deletedAt: null };
      return { deletedAt: null, OR: [{ userId: u.id }, { userId: { in: others }, private: false }] };
    },
    async visibleIncomes(u) {
      const others = (await scope.memberIds(u)).filter((id) => id !== u.id);
      if (!others.length) return { userId: u.id, deletedAt: null };
      return { deletedAt: null, OR: [{ userId: u.id }, { userId: { in: others }, private: false }] };
    },
    async goalExpenses(u) {
      const h = await household(u);
      if (!h) return { userId: u.id, deletedAt: null };
      return { userId: { in: h.users.map((m) => m.id) }, private: false, deletedAt: null };
    },
    async budgetOwnerId(u) {
      const h = await household(u);
      return h ? h.hh.ownerId : u.id;
    },
    async hasAccessFamily(u, now) {
      if (hasAccess(u, now)) return true;
      const h = await household(u);
      return !!h?.users.some((m) => m.plan === 'FAMILY' && hasAccess(m, now));
    },
  };
  return scope;
}
