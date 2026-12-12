import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { canOpenSystem, nobody } from './auth.js';
import { stubWhoAmI } from './whoami-stub.test-support.js';

const req = (cookie?: string): IncomingMessage => ({ headers: cookie === undefined ? {} : { cookie } }) as IncomingMessage;

describe('кто вошёл', () => {
  it('без входа (1.3) никто не вошёл, даже с cookie подмены', () => {
    expect(nobody(req('system-stub-user=master'))).toBeNull();
  });

  it('подмена в тестах: без cookie Мастер, с cookie — роль и id, чужое значение — никто', () => {
    expect(stubWhoAmI(req())).toEqual({ id: 'master', role: 'master' });
    expect(stubWhoAmI(req('a=1; system-stub-user=employee:u2'))).toEqual({ id: 'u2', role: 'employee' });
    expect(stubWhoAmI(req('system-stub-user=admin'))).toBeNull();
  });

  it('право на «Систему» только у Мастера', () => {
    expect(canOpenSystem({ id: 'm', role: 'master' })).toBe(true);
    expect(canOpenSystem({ id: 'e', role: 'employee' })).toBe(false);
  });
});
