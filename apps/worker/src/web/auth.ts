import { createHash, randomBytes } from 'node:crypto';
import type { PrismaClient, User } from '@assessoria/db';

export const LOGIN_TOKEN_TTL_MS = 15 * 60 * 1000;
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Máximo de links gerados por usuário na janela de validade (evita spam de links). */
export const MAX_LINKS_PER_WINDOW = 5;
export const SESSION_COOKIE = 'sid';

type AuthDb = Pick<PrismaClient, 'webLoginToken' | 'webSession' | 'user'>;

/** Só o hash vai para o banco: um vazamento da tabela não dá acesso. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function newToken(): string {
  return randomBytes(32).toString('base64url');
}

export class TooManyLinksError extends Error {
  constructor() {
    super('links demais');
    this.name = 'TooManyLinksError';
  }
}

/**
 * Cria o link mágico. O token vai no fragmento (`#t=`): não é enviado ao servidor em
 * requisições HTTP, então não aparece em logs nem é consumido pelo robô de pré-visualização
 * de links do WhatsApp — a página lê o fragmento e troca o token por sessão via POST.
 */
export async function createLoginLink(db: Pick<PrismaClient, 'webLoginToken'>, userId: string, appUrl: string, now: Date): Promise<string> {
  const recent = await db.webLoginToken.count({
    where: { userId, createdAt: { gt: new Date(now.getTime() - LOGIN_TOKEN_TTL_MS) } },
  });
  if (recent >= MAX_LINKS_PER_WINDOW) throw new TooManyLinksError();
  const token = newToken();
  await db.webLoginToken.create({
    data: { userId, tokenHash: hashToken(token), createdAt: now, expiresAt: new Date(now.getTime() + LOGIN_TOKEN_TTL_MS) },
  });
  return `${appUrl.replace(/\/$/, '')}/entrar#t=${token}`;
}

/** Troca o token do link por uma sessão. Uso único (marca `usedAt` atomicamente). */
export async function consumeLoginToken(db: AuthDb, token: string, now: Date): Promise<{ sessionToken: string; expiresAt: Date; userId: string } | null> {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
  const tokenHash = hashToken(token);
  const { count } = await db.webLoginToken.updateMany({
    where: { tokenHash, usedAt: null, expiresAt: { gt: now } },
    data: { usedAt: now },
  });
  if (count === 0) return null;
  const row = await db.webLoginToken.findUnique({ where: { tokenHash } });
  if (!row) return null;

  const sessionToken = newToken();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
  await db.webSession.create({ data: { userId: row.userId, tokenHash: hashToken(sessionToken), expiresAt } });
  return { sessionToken, expiresAt, userId: row.userId };
}

/** Usuário da sessão, se válida (não expirada, não revogada, termos aceitos). */
export async function userFromSession(db: AuthDb, sessionToken: string | undefined, now: Date): Promise<User | null> {
  if (!sessionToken) return null;
  const session = await db.webSession.findUnique({ where: { tokenHash: hashToken(sessionToken) } });
  if (!session || session.revokedAt || session.expiresAt <= now) return null;
  const user = await db.user.findUnique({ where: { id: session.userId } });
  return user?.termsAcceptedAt ? user : null;
}

export async function revokeSession(db: Pick<PrismaClient, 'webSession'>, sessionToken: string, now: Date): Promise<void> {
  await db.webSession.updateMany({ where: { tokenHash: hashToken(sessionToken), revokedAt: null }, data: { revokedAt: now } });
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of header?.split(';') ?? []) {
    const i = part.indexOf('=');
    if (i === -1) continue;
    const k = part.slice(0, i).trim();
    if (!k || k in out) continue;
    try {
      out[k] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      /* cookie malformado: ignora */
    }
  }
  return out;
}

export function sessionCookie(value: string, opts: { secure: boolean; maxAgeSeconds: number }): string {
  return [
    `${SESSION_COOKIE}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(opts.maxAgeSeconds))}`,
    ...(opts.secure ? ['Secure'] : []),
  ].join('; ');
}

export const webMsg = {
  link: (url: string) =>
    `🔐 Seu link de acesso ao painel:\n${url}\n\nVale por 15 minutos e funciona uma vez só. *Não compartilhe* — quem abrir entra na sua conta.`,
  tooMany: 'Você pediu vários links seguidos. 😅 Use o último que mandei ou tente de novo em 15 minutos.',
  error: 'Não consegui gerar o link agora. Tente de novo daqui a pouco.',
};

const WEB_COMMANDS = new Set(['painel', 'entrar', 'site', 'acessar painel', 'abrir painel', 'login', 'dashboard']);

/** Recebe o texto já normalizado (`normalizeCommand`). */
export function isWebCommand(cmd: string): boolean {
  return WEB_COMMANDS.has(cmd);
}
