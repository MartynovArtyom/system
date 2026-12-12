import { describe, expect, it } from 'vitest';
import { hashInviteToken, INVITE_TTL_MS, inviteState, isWellFormedToken, newInviteToken, sameHash, type InviteRecord } from './invite-token.js';

describe('код приглашения', () => {
  it('в базу идёт только хеш: по хешу код не восстановить, хеш совпадает с хешем кода', () => {
    const { token, hash } = newInviteToken();
    expect(isWellFormedToken(token)).toBe(true);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(token);
    expect(hashInviteToken(token)).toBe(hash);
    expect(sameHash(hashInviteToken(token), hash)).toBe(true);
  });

  it('коды не повторяются', () => {
    const seen = new Set(Array.from({ length: 1000 }, () => newInviteToken().token));
    expect(seen.size).toBe(1000);
  });

  it('чужой или испорченный код не совпадает', () => {
    const a = newInviteToken();
    const b = newInviteToken();
    expect(sameHash(hashInviteToken(b.token), a.hash)).toBe(false);
    expect(sameHash('', a.hash)).toBe(false);
    expect(isWellFormedToken(a.token + 'x')).toBe(false);
    expect(isWellFormedToken('../../etc/passwd')).toBe(false);
  });
});

describe('срок и одноразовость', () => {
  const created = new Date('2026-12-12T10:00:00Z');
  const rec = (over: Partial<InviteRecord> = {}): InviteRecord => ({ tokenHash: 'ab', createdAt: created, usedAt: null, revokedAt: null, ...over });

  it('действует 7 дней, ровно через 7 дней уже нет', () => {
    expect(INVITE_TTL_MS).toBe(7 * 24 * 3600 * 1000);
    expect(inviteState(rec(), new Date(created.getTime() + INVITE_TTL_MS - 1))).toBe('valid');
    expect(inviteState(rec(), new Date(created.getTime() + INVITE_TTL_MS))).toBe('expired');
  });

  it('использованная не действует, даже в срок', () => {
    expect(inviteState(rec({ usedAt: new Date(created.getTime() + 1000) }), new Date(created.getTime() + 2000))).toBe('used');
  });

  it('погашенная повторным приглашением не действует', () => {
    expect(inviteState(rec({ revokedAt: new Date(created.getTime() + 1000) }), new Date(created.getTime() + 2000))).toBe('revoked');
  });

  it('запись «из будущего» не действует', () => {
    expect(inviteState(rec(), new Date(created.getTime() - 1000))).toBe('expired');
  });
});
