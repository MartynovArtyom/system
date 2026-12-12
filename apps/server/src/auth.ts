import type { IncomingMessage } from 'node:http';

/** Роль человека, насколько она нужна каркасу интерфейса (карточка 1.5). */
export type Role = 'master' | 'employee';

export interface CurrentUser {
  id: string;
  role: Role;
}

/**
 * Одна функция «кто вошёл и какая у него роль». Настоящую даёт вход (карточка 1.3);
 * до её слияния никто не вошёл. Заглушки входа в коде продукта нет (решение тимлида, #32).
 */
export type WhoAmI = (req: IncomingMessage) => CurrentUser | null;

/** Право на раздел «Система» (Т04.11): пока только у Мастера, роли с правами придут с карточкой ролей. */
export function canOpenSystem(user: CurrentUser): boolean {
  return user.role === 'master';
}

/** До слияния входа (карточка 1.3) никто не вошёл. Подмена шва — только в модульных тестах. */
export const nobody: WhoAmI = () => null;
