import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import type { Role, WhoAmI } from './auth.js';

/**
 * Только для модульных тестов: подмена шва «кто вошёл». Имя *.test.ts — файл не входит в сборку по общему правилу
 * tsconfig.build.json. Свой тест здесь же; другие тестовые файлы, импортируя подмену, прогоняют его ещё раз — это безвредно.
 * Роль из cookie `system-stub-user`: `master` или `employee`, через «:» необязательный id. Без cookie — Мастер `master`.
 */
export const STUB_COOKIE = 'system-stub-user';
const STUB_VALUE = /^(master|employee)(?::([A-Za-z0-9_-]{1,64}))?$/;

export const stubWhoAmI: WhoAmI = async (req: IncomingMessage) => {
  const m = /(?:^|;\s*)system-stub-user=([^;]*)/.exec(req.headers.cookie ?? '');
  if (!m) return { id: 'master', role: 'master' };
  const v = STUB_VALUE.exec(m[1] ?? '');
  if (!v) return null;
  const role = v[1] as Role;
  return { id: v[2] ?? role, role };
};

describe('подмена «кто вошёл» для тестов', () => {
  const req = (cookie?: string): IncomingMessage => ({ headers: cookie === undefined ? {} : { cookie } }) as IncomingMessage;
  it('без cookie Мастер, с cookie — роль и id, чужое значение — никто', async () => {
    expect(await stubWhoAmI(req())).toEqual({ id: 'master', role: 'master' });
    expect(await stubWhoAmI(req('a=1; system-stub-user=employee:u2'))).toEqual({ id: 'u2', role: 'employee' });
    expect(await stubWhoAmI(req('system-stub-user=admin'))).toBeNull();
  });
});
