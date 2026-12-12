import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { canOpenSystem, nobody, whoAmIFromSession } from './auth.js';
import { stubWhoAmI } from './whoami-stub.test-support.js';

const req = (cookie?: string): IncomingMessage => ({ headers: cookie === undefined ? {} : { cookie } }) as IncomingMessage;

describe('кто вошёл', () => {
  it('без входа (1.3) никто не вошёл, даже с cookie подмены', async () => {
    expect(await nobody(req('system-stub-user=master'))).toBeNull();
  });

  it('подмена в тестах: без cookie Мастер, с cookie — роль и id, чужое значение — никто', async () => {
    expect(await stubWhoAmI(req())).toEqual({ id: 'master', role: 'master' });
    expect(await stubWhoAmI(req('a=1; system-stub-user=employee:u2'))).toEqual({ id: 'u2', role: 'employee' });
    expect(await stubWhoAmI(req('system-stub-user=admin'))).toBeNull();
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
        return seen.includes('m') ? { id: '6f1c2b0e-8a8e-4c55-9a51-1f0a3c1b2d01', isMaster: true } : null;
      },
    });
    expect(await who(req('session=m'))).toEqual({ id: '6f1c2b0e-8a8e-4c55-9a51-1f0a3c1b2d01', role: 'master' });
    expect(seen).toBe('session=m');
    expect(await who(req('session=x'))).toBeNull();
  });
});
