import type { IncomingMessage } from 'node:http';

/** Роль человека, насколько она нужна каркасу интерфейса (карточка 1.5). */
export type Role = 'master' | 'employee';

export interface CurrentUser {
  id: string;
  role: Role;
  /** Адрес для записи в журнал «кто» (карточка 2.2); есть у настоящего входа. */
  email?: string;
}

/**
 * Одна функция «кто вошёл и какая у него роль». Настоящую даёт вход (карточка 1.3);
 * до её слияния никто не вошёл. Заглушки входа в коде продукта нет (решение тимлида, #32).
 */
export type WhoAmI = (req: IncomingMessage) => Promise<CurrentUser | null>;

/** Право на раздел «Система» (Т04.11): пока только у Мастера, роли с правами придут с карточкой ролей. */
export function canOpenSystem(user: CurrentUser): boolean {
  return user.role === 'master';
}

/** До слияния входа (карточка 1.3) никто не вошёл. Подмена шва — только в модульных тестах. */
export const nobody: WhoAmI = async () => null;

/** Что нужно от входа (карточка 1.3, интерфейс Auth в @system/db): кто вошёл по cookie запроса. */
export interface SessionSource {
  currentUser(headers: Headers): Promise<{ readonly id: string; readonly email?: string; readonly isMaster: boolean } | null>;
}

/** Шов «кто вошёл» поверх входа 1.3: Мастер — тот, кого создал установщик; роли с правами придут позже. */
export function whoAmIFromSession(source: SessionSource): WhoAmI {
  return async (req) => {
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers.set(name, value);
      else if (Array.isArray(value)) for (const v of value) headers.append(name, v);
    }
    const user = await source.currentUser(headers);
    return user ? { id: user.id, role: user.isMaster ? 'master' : 'employee', ...(user.email ? { email: user.email } : {}) } : null;
  };
}
