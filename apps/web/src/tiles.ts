/** Плитки на стороне интерфейса: та же модель, что у сервера (apps/server/src/tiles.ts), сервер — источник правды. */
export const PINNABLE = ['desk', 'comp', 'shelf', 'projects', 'chats', 'processes'] as const;
export type TileId = 'cabinet' | 'knowledge' | 'system' | (typeof PINNABLE)[number];

export interface Tile {
  id: TileId;
  group: 'builtin' | 'pinned';
  removable: boolean;
}

/** Куда ведёт плитка. Проекты, агенты и процессы пока ведут на заглушки своих разделов (карточка 1.5, Т04.10). */
export const TILE_TARGET: Record<TileId, string> = {
  cabinet: '/cabinet',
  knowledge: '/stub/knowledge',
  system: '/system',
  desk: '/stub/desk',
  comp: '/cabinet/comp',
  shelf: '/cabinet/shelf',
  projects: '/stub/projects',
  chats: '/stub/chats',
  processes: '/stub/processes',
};

export const order = (tiles: readonly Tile[]): TileId[] => tiles.map((x) => x.id);

/** Сдвиг плитки на одну позицию внутри своей группы (Э11 «Переместить влево/вправо»). */
export function move(tiles: readonly Tile[], id: TileId, dir: -1 | 1): TileId[] {
  const ids = order(tiles);
  const i = ids.indexOf(id);
  const self = tiles[i];
  if (!self) return ids;
  let j = i + dir;
  while (j >= 0 && j < tiles.length && tiles[j]?.group !== self.group) j += dir;
  const other = tiles[j];
  if (!other) return ids;
  ids[i] = other.id;
  ids[j] = id;
  return ids;
}

export function add(tiles: readonly Tile[], id: TileId): TileId[] {
  const ids = order(tiles);
  return ids.includes(id) ? ids : [...ids, id];
}

export function remove(tiles: readonly Tile[], id: TileId): TileId[] {
  return tiles.filter((x) => x.id !== id || !x.removable).map((x) => x.id);
}

/** Вернуть откреплённую плитку на её прежнее место (Э10 «Откреплено · Вернуть»). */
export function restoreAt(tiles: readonly Tile[], id: TileId, index: number): TileId[] {
  const ids = order(tiles).filter((x) => x !== id);
  ids.splice(Math.min(Math.max(index, 0), ids.length), 0, id);
  return ids;
}

export function addable(tiles: readonly Tile[]): TileId[] {
  const have = new Set(order(tiles));
  return PINNABLE.filter((id) => !have.has(id));
}
