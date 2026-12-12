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
  saveOrder: (order: TileId[]) => Promise<void>;
}

export const AppContext = createContext<AppState | null>(null);

export function useApp(): AppState {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('AppContext не задан');
  return ctx;
}
