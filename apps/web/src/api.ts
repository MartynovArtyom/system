import type { Lang } from './i18n';
import type { Tile, TileId } from './tiles';

export interface Me {
  user: { id: string; role: 'master' | 'employee' };
  canOpenSystem: boolean;
  /** Полный хеш работающей версии — только при праве на раздел «Система» (Т01.18). */
  version?: string;
  /** Язык человека: свой выбор или язык встречи (карточка 1.6). */
  language: Lang;
}

/** Язык встречи и оформление установки: публично, нужно и экрану входа. */
export interface Brand {
  language: Lang;
  primary: string | null;
  logo: string | null;
}

export class NotSignedIn extends Error {}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`${status} ${code}`);
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { credentials: 'same-origin', ...init });
  if (res.status === 401) throw new NotSignedIn();
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(res.status, body.error ?? 'error');
  }
  return (await res.json()) as T;
}

const putJson = <T>(path: string, body: unknown): Promise<T> =>
  call<T>(path, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export const getMe = (): Promise<Me> => call<Me>('/api/me');
export const getBrand = (): Promise<Brand> => call<Brand>('/api/brand');
export const putLanguage = (language: Lang): Promise<unknown> => putJson('/api/me/language', { language });
/** Т04.32: выбор со входа — языком человека, если своего нет; в ответе действующий язык. */
export const postLoginLanguage = async (language: Lang): Promise<Lang> =>
  (
    await call<{ language: Lang }>('/api/me/language/initial', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ language }),
    })
  ).language;

export const getTiles = async (): Promise<Tile[]> => (await call<{ tiles: Tile[] }>('/api/tiles')).tiles;
export const putTiles = async (order: TileId[]): Promise<Tile[]> => (await putJson<{ tiles: Tile[] }>('/api/tiles', { order })).tiles;

export interface AppearanceInput {
  language?: Lang;
  /** null — сбросить цвет компании к значению по умолчанию. */
  primary?: string | null;
  logo?: { type: string; data: string };
}
export const putAppearance = (input: AppearanceInput): Promise<Brand> => putJson<Brand>('/api/appearance', input);
/** Данные экрана Э89 — с проверкой права на сервере (только Мастер, Т11.03), а не из открытого /api/brand. */
export const getAppearance = (): Promise<Brand> => call<Brand>('/api/appearance');

/** Запись журнала (карточка 2.2), как её отдаёт GET /api/journal. */
export interface JournalEntry {
  id: string;
  when: string;
  action: string;
  who: string;
  via: { kind: string; id: string | null; label: string | null } | null;
  object: { type: string; id: string | null } | null;
  /** Поля «было → стало»: имена и значения закрытых списков — кодами, введённое человеком — как есть. */
  change: Record<string, { before?: unknown; after?: unknown }>;
}

export interface JournalPage {
  entries: JournalEntry[];
  total: number;
  page: number;
  pageSize: number;
}

export interface JournalFilters {
  search?: string;
  who?: string;
  action?: string;
  from?: string;
  to?: string;
  page?: number;
}

export const getJournal = (f: JournalFilters): Promise<JournalPage> => {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) if (v !== undefined && v !== '') params.set(k, String(v));
  const qs = params.toString();
  return call<JournalPage>(`/api/journal${qs ? `?${qs}` : ''}`);
};
