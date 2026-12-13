import { createContext, useContext } from 'react';
import type { Me } from './api';
import type { Key, Lang } from './i18n';
import type { Tile, TileId } from './tiles';

export interface AppState {
  lang: Lang;
  setLang: (lang: Lang) => void;
  tr: (key: Key) => string;
  me: Me;
  tiles: Tile[];
  /** Сохранить набор и порядок плиток; false — сервер не принял, на экране остаётся прежний порядок. */
  saveOrder: (order: TileId[]) => Promise<boolean>;
  /** Последнее сохранение не удалось (сообщение видно на странице до следующего удачного). */
  saveFailed: boolean;
}

export const AppContext = createContext<AppState | null>(null);

export function useApp(): AppState {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('AppContext не задан');
  return ctx;
}
