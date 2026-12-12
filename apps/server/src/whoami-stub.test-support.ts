import type { IncomingMessage } from 'node:http';
import type { Role, WhoAmI } from './auth.js';

/**
 * Только для модульных тестов (в сборку не входит): подмена шва «кто вошёл» до карточки 1.3.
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
