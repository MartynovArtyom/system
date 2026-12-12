import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { getMe, getTiles, NotSignedIn, putTiles, type Me } from './api';
import { AppContext, type AppState } from './app-context';
import { isLang, t, type Lang } from './i18n';
import { replace, usePath } from './router';
import {
  CabinetScreen,
  CompScreen,
  HomeScreen,
  SettingsScreen,
  ShelfScreen,
  StubScreen,
  SystemScreen,
  TilesScreen,
} from './screens';
import type { Tile, TileId } from './tiles';

const LANG_KEY = 'system-lang';

function initialLang(): Lang {
  const saved = window.localStorage.getItem(LANG_KEY);
  return isLang(saved) ? saved : 'uk';
}

type Load = { state: 'loading' } | { state: 'error'; signedOut: boolean } | { state: 'ready'; me: Me; tiles: Tile[] };

function route(path: string, me: Me): ReactNode {
  switch (path) {
    case '/home':
      return <HomeScreen />;
    case '/home/tiles':
      return <TilesScreen />;
    case '/cabinet':
      return <CabinetScreen />;
    case '/cabinet/comp':
      return <CompScreen />;
    case '/cabinet/shelf':
      return <ShelfScreen />;
    case '/cabinet/settings':
      return <SettingsScreen />;
    case '/system':
      // У роли без права раздела нет (Т04.11): адрес ведёт на главный экран.
      return me.canOpenSystem ? <SystemScreen /> : null;
  }
  if (path.startsWith('/stub/')) return <StubScreen name={path.slice('/stub/'.length)} />;
  return null;
}

export function App(): ReactNode {
  const [lang, setLangState] = useState<Lang>(initialLang);
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const path = usePath();

  const fetchAll = useCallback(() => {
    setLoad({ state: 'loading' });
    Promise.all([getMe(), getTiles()])
      .then(([me, tiles]) => setLoad({ state: 'ready', me, tiles }))
      .catch((err: unknown) => setLoad({ state: 'error', signedOut: err instanceof NotSignedIn }));
  }, []);

  useEffect(fetchAll, [fetchAll]);

  useEffect(() => {
    document.documentElement.lang = lang;
    document.title = t(lang, 'appName');
  }, [lang]);

  const setLang = useCallback((l: Lang) => {
    window.localStorage.setItem(LANG_KEY, l);
    setLangState(l);
  }, []);

  const saveOrder = useCallback(async (order: TileId[]) => {
    const tiles = await putTiles(order);
    setLoad((prev) => (prev.state === 'ready' ? { ...prev, tiles } : prev));
  }, []);

  const ctx = useMemo<AppState | null>(
    () =>
      load.state === 'ready'
        ? { lang, setLang, tr: (k) => t(lang, k), me: load.me, tiles: load.tiles, saveOrder }
        : null,
    [lang, setLang, load, saveOrder],
  );

  const screen = ctx ? route(path, ctx.me) : null;
  useEffect(() => {
    if (ctx && screen === null) replace('/home');
  }, [ctx, screen]);

  if (load.state === 'loading') return <p className="status">{t(lang, 'loading')}</p>;
  if (load.state === 'error') {
    return (
      <p className="status" role="alert">
        {t(lang, load.signedOut ? 'notSignedIn' : 'loadError')}{' '}
        {!load.signedOut && (
          <button type="button" onClick={fetchAll}>
            {t(lang, 'retry')}
          </button>
        )}
      </p>
    );
  }
  return <AppContext.Provider value={ctx}>{screen}</AppContext.Provider>;
}
