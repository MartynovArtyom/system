import type { Database } from '@system/db';
import { canOpenSystem, type CurrentUser } from './auth.js';

/**
 * Плитки главного экрана (Э10, Э11; Т04.06–Т04.11).
 * Группа «Из коробки»: «Мой кабинет», «База знаний», «Система» (только у кого есть право; у Мастера не убирается).
 * Группа «Закреплено вами»: то, что человек добавил сам в настройке главного экрана (Э11).
 * Группа «От роли» появится с ролями: сейчас ролей с плитками нет, и группа не показывается.
 */
export const BUILTIN_TILES = ['cabinet', 'knowledge', 'system'] as const;
/**
 * Что можно закрепить (Э11 «Добавить плитку»): разделы кабинета Стол, Комп, Полка;
 * проект, агент и процесс — пока проектов, агентов и процессов нет, плитка ведёт на заглушку их раздела.
 */
export const PINNABLE_TILES = ['desk', 'comp', 'shelf', 'project', 'agent', 'process'] as const;

export type BuiltinTile = (typeof BUILTIN_TILES)[number];
export type PinnableTile = (typeof PINNABLE_TILES)[number];
export type TileId = BuiltinTile | PinnableTile;

export interface Tile {
  id: TileId;
  group: 'builtin' | 'pinned';
  removable: boolean;
}

const BUILTIN = new Set<string>(BUILTIN_TILES);
const PINNABLE = new Set<string>(PINNABLE_TILES);

export function isTileId(value: unknown): value is TileId {
  return typeof value === 'string' && (BUILTIN.has(value) || PINNABLE.has(value));
}

/** Права роли, от которых зависят плитки (карточка 5.1). */
export interface TileRights {
  readonly grantAccess: boolean;
  readonly backupKeep?: boolean;
}

/**
 * Плитки из коробки, которые видит этот человек. «Система» — у Мастера и у роли с правом задавать доступ или срок хранения
 * копий: и то и другое задают там (Т11.16–Т11.18, Т01.22). Остального в разделе плитка не открывает: его адреса по-прежнему
 * спрашивают canOpenSystem.
 */
export function builtinFor(user: CurrentUser, rights?: TileRights): BuiltinTile[] {
  return BUILTIN_TILES.filter((id) => id !== 'system' || canOpenSystem(user) || rights?.grantAccess === true || rights?.backupKeep === true);
}

/** Свежая установка, новый человек (Т04.08): «Мой кабинет», «База знаний» и «Система» по праву. */
export function defaultOrder(user: CurrentUser, rights?: TileRights): TileId[] {
  return [...builtinFor(user, rights)];
}

/**
 * Приводит присланный порядок к допустимому: убирает неизвестное и повторы, плитки из коробки
 * не убираются (недостающие встают в конец списка), «Система» без права убирается.
 */
export function normalizeOrder(user: CurrentUser, order: readonly unknown[], rights?: TileRights): TileId[] {
  const seen = new Set<string>();
  const allowedBuiltin = new Set<string>(builtinFor(user, rights));
  const out: TileId[] = [];
  for (const id of order) {
    if (!isTileId(id) || seen.has(id)) continue;
    if (BUILTIN.has(id) && !allowedBuiltin.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  for (const id of builtinFor(user, rights)) if (!seen.has(id)) out.push(id);
  return out;
}

export function toTiles(order: readonly TileId[]): Tile[] {
  return order.map((id) =>
    BUILTIN.has(id) ? { id, group: 'builtin', removable: false } : { id, group: 'pinned', removable: true },
  );
}

/** Хранилище набора и порядка плиток человека: на сервере — база через шов (dbTileStore), в тестах — память. */
export interface TileStore {
  get(userId: string): Promise<readonly TileId[] | undefined>;
  set(userId: string, order: readonly TileId[]): Promise<void>;
}

export function memoryTileStore(): TileStore {
  const data = new Map<string, TileId[]>();
  return {
    get: async (userId) => data.get(userId),
    set: async (userId, order) => {
      data.set(userId, [...order]);
    },
  };
}

/** Плитки в базе через шов @system/db. Что пришло из базы, сервер ещё раз приводит к допустимому (normalizeOrder). */
export function dbTileStore(db: Pick<Database, 'tiles'>): TileStore {
  return {
    get: async (userId) => (await db.tiles.get(userId))?.filter(isTileId),
    set: (userId, order) => db.tiles.set(userId, order),
  };
}

export async function tilesFor(store: TileStore, user: CurrentUser, rights?: TileRights): Promise<Tile[]> {
  const saved = await store.get(user.id);
  return toTiles(saved === undefined ? defaultOrder(user, rights) : normalizeOrder(user, saved, rights));
}

export async function saveTiles(store: TileStore, user: CurrentUser, order: readonly unknown[], rights?: TileRights): Promise<Tile[]> {
  const normalized = normalizeOrder(user, order, rights);
  await store.set(user.id, normalized);
  return toTiles(normalized);
}
