import { AGENT_PREFIX, AgentScreen } from './agents';
import { AccessScreen, ACCESS_PATH, CATEGORIES_PATH } from './base-access';
import { DATA_PATH, DataScreen } from './backups';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { getBrand, getMe, getTiles, NotSignedIn, postLoginLanguage, putLanguage, putTiles, type Brand, type Me } from './api';
import { applyLoginChoice, rememberLoginChoice, switchLanguage } from './language';
import { AppContext, type AppState } from './app-context';
import { INSTALL_PATH, InstallScreen, LOGIN_PATH, LoginScreen, RECOVER_PATH, RecoverScreen } from './auth/screens';
import { applyBrand, applyLanguage } from './brand';
import { isLang, t, type Lang } from './i18n';
import { ARCHIVE_PATH, CHAT_PREFIX, ChatScreen, CompScreen } from './chat';
import { DESK_PATH, DeskScreen } from './desk';
import { JournalScreen } from './journal';
import { MODELS_PATH } from './models-path';
import { PRICES_PATH } from './llm-limits';
import { NotificationsProvider } from './notifications-context';
import { INVITE_PREFIX, InviteScreen, PEOPLE_PATH, PeopleScreen } from './people/screens';
import { KNOWLEDGE_PATH, READER_PATH } from './base-model';
import { KnowledgeScreen } from './knowledge';
import { NEW_SKILL_PATH, SHELF_PATH, SKILL_PREFIX } from './skill-model';
import { NewSkillScreen, ShelfScreen, SkillScreen } from './skills';
import { ReaderScreen } from './reader';
import { replace, usePath } from './router';
import { ROLE_PREFIX, ROLES_PATH, RolesScreen } from './roles';
import {
  AppearanceScreen,
  CabinetScreen,
  HomeScreen,
  SettingsScreen,
  StubScreen,
  SystemScreen,
  TilesScreen,
} from './screens';
import { SecurityScreen, ServicesScreen } from './system-login';
import { THING_PREFIX } from './thing-model';
import { ThingScreen } from './things';
import type { Tile, TileId } from './tiles';
import { TYPES_PATH, TypesScreen } from './types-screen';

type Load = { state: 'loading' } | { state: 'error'; signedOut: boolean } | { state: 'ready'; me: Me; tiles: Tile[] };

/** Язык, если сервер его не подставил: английский (язык встречи по умолчанию, решение тимлида в #40). */
const FALLBACK_LANG: Lang = 'en';

/**
 * Язык страницы сервер подставляет в <html lang> ещё в HTML: вошедшему — его язык (Т04.23),
 * на экранах входа — язык встречи (Т04.22). Интерфейс начинает с него и не мигает другим языком.
 */
function initialLang(): Lang {
  const fromPage = document.documentElement.lang.toLowerCase().split('-')[0];
  return isLang(fromPage) ? fromPage : FALLBACK_LANG;
}

const setsAccess = (me: Me): boolean => me.canOpenSystem || me.rights?.grantAccess === true;

function route(path: string, me: Me): ReactNode {
  switch (path) {
    case '/home':
      return <HomeScreen />;
    case '/home/tiles':
      return <TilesScreen />;
    case KNOWLEDGE_PATH:
      // Э60 и Э65 (карточка 5.12): база знаний, она же поиск.
      return <KnowledgeScreen />;
    case READER_PATH:
      return <ReaderScreen id={null} />;
    case '/cabinet':
      return <CabinetScreen />;
    case '/cabinet/comp':
      return <CompScreen />;
    case ARCHIVE_PATH:
      return <CompScreen archive />;
    case DESK_PATH:
      return <DeskScreen />;
    case SHELF_PATH:
      return <ShelfScreen />;
    case NEW_SKILL_PATH:
      return <NewSkillScreen />;
    case '/cabinet/settings':
      return <SettingsScreen />;
    case MODELS_PATH:
      // Вкладка «Модели» (карточка 3.3): свои подключения к моделям — у любого вошедшего (Т02.01).
      return <SettingsScreen tab="models" />;
    case '/system':
      // У роли без права раздела нет (Т04.11): адрес ведёт на главный экран.
      return setsAccess(me) ? <SystemScreen /> : null;
    case ROLES_PATH:
      // Э82 (карточка 5.3): роли создаёт и меняет только Мастер.
      return me.canOpenSystem ? <RolesScreen /> : null;
    case ACCESS_PATH:
      // Э83 (карточка 5.3): Мастер и роль с правом задавать доступ (Т11.16–Т11.18).
      return setsAccess(me) ? <AccessScreen /> : null;
    case CATEGORIES_PATH:
      return setsAccess(me) ? <AccessScreen tab="categories" /> : null;
    case TYPES_PATH:
      // Подтипы документов (карточка 5.13; Т16.48): на сервере их правит только Мастер.
      return me.canOpenSystem ? <TypesScreen /> : null;
    case PEOPLE_PATH:
      return me.canOpenSystem ? <PeopleScreen /> : null;
    case '/system/security':
      return me.canOpenSystem ? <SecurityScreen /> : null;
    case '/system/services':
      return me.canOpenSystem ? <ServicesScreen /> : null;
    case PRICES_PATH:
      // Вкладка «Цены моделей» Э84 (карточка 3.20): правка цен — право «Система» (Т02.40).
      return me.canOpenSystem ? <ServicesScreen tab="prices" /> : null;
    case '/system/appearance':
      // Э89 — только Мастер и роли с правом (Т04.22).
      return me.canOpenSystem ? <AppearanceScreen /> : null;
    case DATA_PATH:
      // Э90 «Данные» (карточка 2.5э): место копий и последняя копия — только Мастер (Т01.11).
      return me.canOpenSystem ? <DataScreen /> : null;
    case '/system/journal':
      // Э87: право на журнал на этапе 2 — у Мастера (проверка — в ядре, здесь только экран).
      return me.canOpenSystem ? <JournalScreen /> : null;
  }
  if (path.startsWith(ROLE_PREFIX) && path.length > ROLE_PREFIX.length && me.canOpenSystem) return <RolesScreen id={path.slice(ROLE_PREFIX.length)} />;
  // Э24 чат с агентом (карточка 3.5): свой чат по адресу; чужой и несуществующий — экран «не найдено».
  if (path.startsWith(CHAT_PREFIX) && path.length > CHAT_PREFIX.length && !path.slice(CHAT_PREFIX.length).includes('/')) {
    return <ChatScreen id={decodeURIComponent(path.slice(CHAT_PREFIX.length))} />;
  }
  // Страница агента (карточка 3.23): свой агент по адресу; чужой и несуществующий — «не найдено».
  if (path.startsWith(AGENT_PREFIX) && path.length > AGENT_PREFIX.length && !path.slice(AGENT_PREFIX.length).includes('/')) {
    return <AgentScreen id={decodeURIComponent(path.slice(AGENT_PREFIX.length))} />;
  }
  // Страница вещи (карточка 5.7): файл, кому дан доступ; закрытая и несуществующая — «нет доступа» (Э64).
  if (path.startsWith(THING_PREFIX) && path.length > THING_PREFIX.length && !path.slice(THING_PREFIX.length).includes('/')) {
    const id = decodeURIComponent(path.slice(THING_PREFIX.length));
    return <ThingScreen key={id} id={id} />;
  }
  // Читалка (Э61, карточка 5.12): документ по адресу.
  if (path.startsWith(`${READER_PATH}/`) && path.length > READER_PATH.length + 1 && !path.slice(READER_PATH.length + 1).includes('/')) {
    return <ReaderScreen id={decodeURIComponent(path.slice(READER_PATH.length + 1))} />;
  }
  // Э51 карточка скилла (карточка 6.56).
  if (path.startsWith(SKILL_PREFIX) && path.length > SKILL_PREFIX.length && !path.slice(SKILL_PREFIX.length).includes('/')) {
    return <SkillScreen id={decodeURIComponent(path.slice(SKILL_PREFIX.length))} />;
  }
  if (path.startsWith('/stub/')) return <StubScreen name={path.slice('/stub/'.length)} />;
  return null;
}

/** Экраны интерфейса по адресу. Экраны входа — карточка 1.3; главный экран и разделы — карточка 1.5. */
export function App(): ReactNode {
  const [lang, setLangState] = useState<Lang>(initialLang);
  const [brand, setBrand] = useState<Brand | null>(null);
  const path = usePath();

  // Оформление открыто и до входа (/api/brand): цвет и логотип есть и на экране входа (Т04.19).
  useEffect(() => {
    let alive = true;
    getBrand()
      .then((b) => {
        if (!alive) return;
        setBrand(b);
      })
      .catch(() => {
        if (alive) setBrand({ language: FALLBACK_LANG, primary: null, logo: null });
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    applyLanguage(lang);
    document.title = t(lang, 'appName');
  }, [lang]);

  useEffect(() => {
    if (brand) applyBrand(brand);
  }, [brand]);

  // Пока человек не вошёл, переключатель меняет язык этой страницы; выбор запоминается до входа (Т04.32).
  const setLocalLang = useCallback((l: Lang) => {
    setLangState(l);
    rememberLoginChoice(l);
  }, []);

  // Вошедшему: выбор хранится за человеком на сервере (Т04.23), не в браузере.
  // Сервер не принял выбор — язык на экране возвращается прежний и видно сообщение (иначе экран и сервер расходятся).
  const [langFailed, setLangFailed] = useState(false);
  const setLang = useCallback(
    (l: Lang) => {
      void switchLanguage(lang, l, putLanguage, setLangState).then((ok) => setLangFailed(!ok));
    },
    [lang],
  );

  if (!brand) return <p className="status">{t(lang, 'loading')}</p>;

  // Экраны входа не ждут «кто вошёл»: они для тех, кто ещё не вошёл. Логотип компании — и здесь (Т04.19).
  const logo = brand.logo ? <img className="brand-logo auth-logo" src={brand.logo} alt={t(lang, 'logoAlt')} data-testid="brand-logo" /> : null;
  switch (path) {
    case LOGIN_PATH:
      return (
        <>
          {logo}
          <LoginScreen lang={lang} setLang={setLocalLang} />
        </>
      );
    case RECOVER_PATH:
      return (
        <>
          {logo}
          <RecoverScreen lang={lang} />
        </>
      );
    case INSTALL_PATH:
      return <InstallScreen lang={lang} />;
  }
  // Э02: ссылка приглашения — до входа (карточка 1.4), на языке встречи и с логотипом (Т04.22, Т04.19).
  if (path.startsWith(INVITE_PREFIX)) {
    return (
      <>
        {logo}
        <InviteScreen lang={lang} token={path.slice(INVITE_PREFIX.length)} />
      </>
    );
  }
  return <Shell path={path} lang={lang} setLang={setLang} langFailed={langFailed} onMeLang={setLangState} brand={brand} setBrand={setBrand} />;
}

interface ShellProps {
  path: string;
  lang: Lang;
  setLang: (l: Lang) => void;
  langFailed: boolean;
  /** Язык вошедшего человека с сервера (без записи обратно). */
  onMeLang: (l: Lang) => void;
  brand: Brand;
  setBrand: (b: Brand) => void;
}

/** Главный экран и разделы: только после входа. */
function Shell({ path, lang, setLang, langFailed, onMeLang, brand, setBrand }: ShellProps): ReactNode {
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [saveFailed, setSaveFailed] = useState(false);

  const fetchAll = useCallback(() => {
    setLoad({ state: 'loading' });
    // Сначала выбор со входа (Т04.32): иначе /api/me вернёт язык встречи, а не выбранный.
    applyLoginChoice(postLoginLanguage, isLang, (err) => err instanceof NotSignedIn)
      .then(() => Promise.all([getMe(), getTiles()]))
      .then(([me, tiles]) => {
        onMeLang(me.language);
        setLoad({ state: 'ready', me, tiles });
      })
      .catch((err: unknown) => setLoad({ state: 'error', signedOut: err instanceof NotSignedIn }));
  }, [onMeLang]);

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
        ? { lang, setLang, langFailed, tr: (k) => t(lang, k), me: load.me, tiles: load.tiles, saveOrder, saveFailed, brand, setBrand }
        : null,
    [lang, setLang, langFailed, load, saveOrder, saveFailed, brand, setBrand],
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
  return (
    <AppContext.Provider value={ctx}>
      <NotificationsProvider>{screen}</NotificationsProvider>
    </AppContext.Provider>
  );
}
