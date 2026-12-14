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
