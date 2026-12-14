import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { canOpenSystem, nobody, whoAmIFromSession } from './auth.js';

const req = (cookie?: string): IncomingMessage => ({ headers: cookie === undefined ? {} : { cookie } }) as IncomingMessage;

describe('кто вошёл', () => {
  it('без входа (1.3) никто не вошёл, даже с cookie подмены', async () => {
    expect(await nobody(req('system-stub-user=master'))).toBeNull();
  });

  it('право на «Систему» только у Мастера', () => {
    expect(canOpenSystem({ id: 'm', role: 'master' })).toBe(true);
    expect(canOpenSystem({ id: 'e', role: 'employee' })).toBe(false);
  });
});

describe('шов «кто вошёл» поверх входа 1.3', () => {
  it('передаёт cookie во вход и переводит isMaster в роль', async () => {
    let seen = '';
    const who = whoAmIFromSession({
      currentUser: async (h) => {
        seen = h.get('cookie') ?? '';
        if (seen === 'session=e') return { id: '0b7d5a52-3c4e-4f7a-8d21-6a9e2f1c4b02', isMaster: false };
        return seen.includes('m') ? { id: '6f1c2b0e-8a8e-4c55-9a51-1f0a3c1b2d01', email: 'm@example.test', isMaster: true } : null;
      },
    });
    // Адрес — для «кто» в журнале (2.2).
    expect(await who(req('session=m'))).toEqual({ id: '6f1c2b0e-8a8e-4c55-9a51-1f0a3c1b2d01', role: 'master', email: 'm@example.test' });
    expect(seen).toBe('session=m');
    // Роль в /api/me (по ней интерфейс показывает «Пригласить») — из того же isMaster, по которому сервер даёт право.
    expect(await who(req('session=e'))).toEqual({ id: '0b7d5a52-3c4e-4f7a-8d21-6a9e2f1c4b02', role: 'employee' });
    expect(await who(req('session=x'))).toBeNull();
  });
});
