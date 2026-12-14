import { createContext, useContext } from 'react';
import type { Brand, Me } from './api';
import type { Key, Lang } from './i18n';
import type { Tile, TileId } from './tiles';

export interface AppState {
  lang: Lang;
  setLang: (lang: Lang) => void;
  /** Последний выбор языка сервер не принял: на экране прежний язык и сообщение. */
  langFailed: boolean;
  tr: (key: Key) => string;
  me: Me;
  tiles: Tile[];
  /** Сохранить набор и порядок плиток; false — сервер не принял, на экране остаётся прежний порядок. */
  saveOrder: (order: TileId[]) => Promise<boolean>;
  /** Последнее сохранение не удалось (сообщение видно на странице до следующего удачного). */
  saveFailed: boolean;
  /** Оформление компании (Т04.19): цвет, логотип, язык встречи. */
  brand: Brand;
  setBrand: (brand: Brand) => void;
}

export const AppContext = createContext<AppState | null>(null);

export function useApp(): AppState {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('AppContext не задан');
  return ctx;
}
