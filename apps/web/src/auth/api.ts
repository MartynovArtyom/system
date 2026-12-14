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
  // Свои ответы сервера несут error; ответы Better Auth (шаг кода, карточка 1.8) — code.
  const obj = body !== null && typeof body === 'object' ? (body as { error?: unknown; code?: unknown }) : {};
  const error = obj.error !== undefined ? String(obj.error) : obj.code !== undefined ? String(obj.code) : '';
  return { ok: false, status: res.status, error };
}

const post = <T>(path: string, data: unknown): Promise<ApiResult<T>> =>
  call<T>(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });

/** Э04: открыт ли установщик (пока нет ни одного Мастера). */
export const installStatus = (): Promise<ApiResult<{ open: boolean; pending?: boolean }>> => call('/api/install');

/** Э04, карточка 1.12: возврат на шаг «запасной код» тем же браузером — новый код, прежний гаснет. */
export const reissueInstallCode = (): Promise<ApiResult<{ recoveryCode: string }>> => post('/api/install/code', {});

/** Э04: «я сохранил код» — шаг подтверждён, установщик больше на него не вернёт. */
export const confirmInstallCode = (): Promise<ApiResult<unknown>> => post('/api/install/saved', {});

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

// Карточка 1.8: код из приложения и вход через Google и Microsoft.

/** Шаг «код из приложения» после пароля: секрет показан только до подтверждения. */
export interface LoginCodeState {
  mode: 'enroll' | 'code';
  secret?: string;
  otpauth?: string;
}

/** Ответ входа (пароль, новый пароль по запасному коду): при включённом коде — шаг кода, сессии ещё нет. */
export function loginCodeOf(data: unknown): LoginCodeState | null {
  if (data === null || typeof data !== 'object' || !('loginCode' in data)) return null;
  const v = (data as { loginCode: unknown }).loginCode;
  if (v === null || typeof v !== 'object') return null;
  const mode = (v as { mode?: unknown }).mode;
  if (mode !== 'enroll' && mode !== 'code') return null;
  const secret = (v as { secret?: unknown }).secret;
  const otpauth = (v as { otpauth?: unknown }).otpauth;
  return { mode, ...(typeof secret === 'string' ? { secret } : {}), ...(typeof otpauth === 'string' ? { otpauth } : {}) };
}

/** Э01 после возврата от поставщика (?step=code): состояние ожидания кода по cookie. */
export const loginCodeState = (): Promise<ApiResult<unknown>> => call('/api/auth/login-code/state');

/** Э01: код из приложения; верный — сессия. */
export const verifyLoginCode = (code: string): Promise<ApiResult<unknown>> => post('/api/auth/login-code/verify', { code });

export type Provider = 'google' | 'microsoft';

/** Э01: какие кнопки поставщиков показать (только настроенные службы). */
export const loginProviders = (): Promise<ApiResult<Record<Provider, boolean>>> => call('/api/login/providers');

/** Э01: кнопка поставщика → адрес его входа (state и адрес возврата ставит сервер). */
export const startProviderSignIn = (provider: Provider): Promise<ApiResult<{ url?: string }>> => post('/api/auth/sign-in/social', { provider });

/** Настройки входа (Э88 «Вход», Э84 службы входа) — только Мастеру, без секретов. */
export interface LoginSettings {
  totp: boolean;
  google: { clientId: string; hasSecret: boolean };
  microsoft: { clientId: string; hasSecret: boolean };
}

export const getLoginSettings = (): Promise<ApiResult<LoginSettings>> => call('/api/system/login-settings');

const put = <T>(path: string, data: unknown): Promise<ApiResult<T>> =>
  call<T>(path, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });

/** Э88, Т03.12: отозвать запасной код Мастера — прежний гаснет, новый в ответе один раз. */
export const revokeRecoveryCode = (): Promise<ApiResult<{ recoveryCode: string }>> => post('/api/system/login-settings/recovery-code', {});

export const setTotpEnabled = (on: boolean): Promise<ApiResult<LoginSettings>> => put('/api/system/login-settings/totp', { on });

export const saveProvider = (provider: Provider, clientId: string, clientSecret: string): Promise<ApiResult<LoginSettings>> =>
  put(`/api/system/login-settings/${provider}`, { clientId, clientSecret });

/** Э95 «Выйти»: закрыть сессию (Better Auth). */
export const signOut = (): Promise<ApiResult<unknown>> => post('/api/auth/sign-out', {});
