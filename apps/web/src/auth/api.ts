// Запросы экранов входа к серверу (apps/server/src/routes.ts).

export type ApiResult<T> = { ok: true; data: T } | { ok: false; status: number; error: string };

async function call<T>(path: string, init?: RequestInit): Promise<ApiResult<T>> {
  let res: Response;
  try {
    res = await fetch(path, { credentials: 'same-origin', ...init });
  } catch {
    return { ok: false, status: 0, error: 'network' };
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // пустое тело — ниже общий ответ
  }
  if (res.ok) return { ok: true, data: body as T };
  const error = body !== null && typeof body === 'object' && 'error' in body ? String((body as { error: unknown }).error) : '';
  return { ok: false, status: res.status, error };
}

const post = <T>(path: string, data: unknown): Promise<ApiResult<T>> =>
  call<T>(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });

/** Э04: открыт ли установщик (пока нет ни одного Мастера). */
export const installStatus = (): Promise<ApiResult<{ open: boolean }>> => call('/api/install');

/** Э04, шаг 1: создать Мастера; в ответе — запасной код, один раз. */
export const createMaster = (email: string, password: string): Promise<ApiResult<{ recoveryCode: string }>> =>
  post('/api/install', { email, password });

/** Э01: вход по почте и паролю (Better Auth). */
export const signIn = (email: string, password: string): Promise<ApiResult<unknown>> =>
  post('/api/auth/sign-in/email', { email, password });

/** Э03: проверить запасной код; верный — новый код и разрешение задать пароль. */
export const checkRecoveryCode = (code: string): Promise<ApiResult<{ newCode: string; resetToken: string }>> =>
  post('/api/recover/check', { code });

/** Э03: новый пароль по разрешению; после него человек вошёл. */
export const setNewPassword = (resetToken: string, password: string): Promise<ApiResult<unknown>> =>
  post('/api/recover/password', { resetToken, password });

/** Э95 «Выйти»: закрыть сессию (Better Auth). */
export const signOut = (): Promise<ApiResult<unknown>> => post('/api/auth/sign-out', {});
