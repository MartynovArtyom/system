// Код ссылки приглашения (карточка 1.4, п. 3): одноразовый, в базе хранится только хеш, срок жизни 7 дней.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** Срок жизни приглашения: 7 дней. */
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Код в ссылке: 32 случайных байта, base64url (43 знака). */
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** Новый код и его хеш. Код уходит в ссылку (письмо или экран Мастера), в базу — только хеш. */
export function newInviteToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: hashInviteToken(token) };
}

/** Хеш кода для хранения и поиска: SHA-256, hex. Случайный код в 256 бит медленного хеша не требует. */
export function hashInviteToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Похож ли текст на код приглашения (до похода в базу). */
export function isWellFormedToken(token: string): boolean {
  return TOKEN_RE.test(token);
}

/** Сравнение хешей за постоянное время. */
export function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

export interface InviteRecord {
  readonly tokenHash: string;
  readonly createdAt: Date;
  /** Когда ссылкой воспользовались (пароль задан); null — ещё нет. */
  readonly usedAt: Date | null;
  /** Когда ссылку погасило повторное приглашение на тот же адрес; null — нет. */
  readonly revokedAt: Date | null;
}

export type InviteState = 'valid' | 'used' | 'revoked' | 'expired';

/** Состояние приглашения на момент now. Действует только одно состояние — valid. */
export function inviteState(invite: InviteRecord, now: Date): InviteState {
  if (invite.usedAt !== null) return 'used';
  if (invite.revokedAt !== null) return 'revoked';
  if (now.getTime() - invite.createdAt.getTime() >= INVITE_TTL_MS) return 'expired';
  if (now.getTime() < invite.createdAt.getTime()) return 'expired'; // запись из будущего не доверяем
  return 'valid';
}
