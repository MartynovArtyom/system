import type { Tile, TileId } from './tiles';

export interface Me {
  user: { id: string; role: 'master' | 'employee' };
  canOpenSystem: boolean;
  /** Полный хеш работающей версии — только при праве на раздел «Система» (Т01.18). */
  version?: string;
}

export class NotSignedIn extends Error {}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { credentials: 'same-origin', ...init });
  if (res.status === 401) throw new NotSignedIn();
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return (await res.json()) as T;
}

export const getMe = (): Promise<Me> => call<Me>('/api/me');

export const getTiles = async (): Promise<Tile[]> => (await call<{ tiles: Tile[] }>('/api/tiles')).tiles;

export const putTiles = async (order: TileId[]): Promise<Tile[]> =>
  (
    await call<{ tiles: Tile[] }>('/api/tiles', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ order }),
    })
  ).tiles;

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
