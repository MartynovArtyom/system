// Запросы экранов людей, почты и приглашения (карточка 1.4) к серверу (apps/server/src/people.ts).
import type { ApiResult } from '../auth/api';
import type { Lang } from '../i18n';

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
  const detail = body !== null && typeof body === 'object' && 'detail' in body ? String((body as { detail: unknown }).detail) : '';
  return { ok: false, status: res.status, error: detail !== '' ? `${error}: ${detail}` : error };
}

const json = <T>(method: string, path: string, data: unknown): Promise<ApiResult<T>> =>
  call<T>(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });

export interface PeopleList {
  /** role — роль человека (карточка 5.1). */
  people: { id: string; email: string; isMaster: boolean; role?: { id: string; builtin: 'master' | 'user' | null; name: string } | null }[];
  invitations: { id: string; email: string; expiresAt: string }[];
}

export const getPeople = (): Promise<ApiResult<PeopleList>> => call('/api/people');

/** Почта подключена — { sent: true }; нет — ссылка приглашения (Т03.13). Язык — для письма. */
export const invitePerson = (email: string, language: Lang): Promise<ApiResult<{ sent: true } | { sent: false; link: string }>> =>
  json('POST', '/api/people/invite', { email, language });

export interface MailSettings {
  host: string;
  port: number;
  user: string;
  from: string;
  ca: string;
  hasKey: boolean;
}

export const getMail = (): Promise<ApiResult<{ settings: MailSettings | null }>> => call('/api/mail');

/** Пустой ключ — прежний ключ остаётся (Т01.14). */
export const saveMail = (form: { host: string; port: string; user: string; key: string; from: string; ca: string }): Promise<ApiResult<{ settings: MailSettings }>> =>
  json('PUT', '/api/mail', form);

export const checkInvite = (token: string): Promise<ApiResult<{ valid: true; email: string } | { valid: false }>> =>
  json('POST', '/api/invite/check', { token });

export const acceptInvite = (token: string, password: string): Promise<ApiResult<unknown>> => json('POST', '/api/invite/accept', { token, password });
