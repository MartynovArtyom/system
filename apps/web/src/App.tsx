import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { getMe, getTiles, NotSignedIn, putTiles, type Me } from './api';
import { AppContext, type AppState } from './app-context';
import { INSTALL_PATH, InstallScreen, LOGIN_PATH, LoginScreen, RECOVER_PATH, RecoverScreen } from './auth/screens';
import { isLang, LANG_KEY, t, type Lang } from './i18n';
import { JournalScreen } from './journal';
import { INVITE_PREFIX, InviteScreen, PEOPLE_PATH, PeopleScreen } from './people/screens';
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
import { SecurityScreen, ServicesScreen } from './system-login';
import type { Tile, TileId } from './tiles';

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
    case PEOPLE_PATH:
      return me.canOpenSystem ? <PeopleScreen /> : null;
    case '/system/security':
      return me.canOpenSystem ? <SecurityScreen /> : null;
    case '/system/services':
      return me.canOpenSystem ? <ServicesScreen /> : null;
    case '/system/journal':
      // Э87: право на журнал на этапе 2 — у Мастера (проверка — в ядре, здесь только экран).
      return me.canOpenSystem ? <JournalScreen /> : null;
  }
  if (path.startsWith('/stub/')) return <StubScreen name={path.slice('/stub/'.length)} />;
  return null;
}

/** Экраны интерфейса по адресу. Экраны входа — карточка 1.3; главный экран и разделы — карточка 1.5. */
export function App(): ReactNode {
  const [lang, setLangState] = useState<Lang>(initialLang);
  const path = usePath();

  useEffect(() => {
    document.documentElement.lang = lang;
    document.title = t(lang, 'appName');
  }, [lang]);

  const setLang = useCallback((l: Lang) => {
    window.localStorage.setItem(LANG_KEY, l);
    setLangState(l);
  }, []);

  // Экраны входа не ждут «кто вошёл»: они для тех, кто ещё не вошёл.
  switch (path) {
    case LOGIN_PATH:
      return <LoginScreen lang={lang} setLang={setLang} />;
    case RECOVER_PATH:
      return <RecoverScreen lang={lang} />;
    case INSTALL_PATH:
      return <InstallScreen lang={lang} />;
  }
  // Э02: ссылка приглашения — до входа (карточка 1.4).
  if (path.startsWith(INVITE_PREFIX)) return <InviteScreen lang={lang} token={path.slice(INVITE_PREFIX.length)} />;
  return <Shell path={path} lang={lang} setLang={setLang} />;
}

/** Главный экран и разделы: только после входа. */
function Shell({ path, lang, setLang }: { path: string; lang: Lang; setLang: (l: Lang) => void }): ReactNode {
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [saveFailed, setSaveFailed] = useState(false);

  const fetchAll = useCallback(() => {
    setLoad({ state: 'loading' });
    Promise.all([getMe(), getTiles()])
      .then(([me, tiles]) => setLoad({ state: 'ready', me, tiles }))
      .catch((err: unknown) => setLoad({ state: 'error', signedOut: err instanceof NotSignedIn }));
  }, []);

  useEffect(fetchAll, [fetchAll]);

  const saveOrder = useCallback(async (order: TileId[]): Promise<boolean> => {
    try {
      const tiles = await putTiles(order);
      setLoad((prev) => (prev.state === 'ready' ? { ...prev, tiles } : prev));
      setSaveFailed(false);
      return true;
    } catch {
      // Порядок на экране не меняли заранее, так что откатывать нечего; показываем сбой.
      setSaveFailed(true);
      return false;
    }
  }, []);

  const ctx = useMemo<AppState | null>(
    () =>
      load.state === 'ready'
        ? { lang, setLang, tr: (k) => t(lang, k), me: load.me, tiles: load.tiles, saveOrder, saveFailed }
        : null,
    [lang, setLang, load, saveOrder, saveFailed],
  );

  const screen = ctx ? route(path, ctx.me) : null;
  useEffect(() => {
    if (ctx && screen === null) replace('/home');
  }, [ctx, screen]);

  // Сессия кончилась, пока страница открыта: на экран входа.
  const signedOut = load.state === 'error' && load.signedOut;
  useEffect(() => {
    if (signedOut) replace(LOGIN_PATH);
  }, [signedOut]);

  if (load.state === 'loading' || signedOut) return <p className="status">{t(lang, 'loading')}</p>;
  if (load.state === 'error') {
    return (
      <p className="status" role="alert">
        {t(lang, 'loadError')}{' '}
        <button type="button" onClick={fetchAll}>
          {t(lang, 'retry')}
        </button>
      </p>
    );
  }
  return <AppContext.Provider value={ctx}>{screen}</AppContext.Provider>;
}
