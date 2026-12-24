import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ApiError, getAppearance, putAppearance } from './api';
import { useApp } from './app-context';
import { signOut } from './auth/api';
import { LOGIN_PATH } from './auth/screens';
import { LANGS, isLang, type Key, type Lang } from './i18n';
import { Link, Page } from './layout';
import { DESK_PATH } from './desk';
import { capped } from './notification-text';
import { useNotifications } from './notifications-context';
import { navigate, replace } from './router';
import { LlmConnectionsTab } from './llm-connections';
import { MODELS_PATH } from './models-path';
import { add, addable, move, remove, restoreAt, TILE_TARGET, type Tile, type TileId } from './tiles';
import { PasswordChangeBlock } from './password-change';

/** Переключатель EN / UK (Э10; Э95 «язык»). Выбор хранится за человеком на сервере (Т04.23). */
function LangSwitch(): ReactNode {
  const { lang, setLang, langFailed, tr } = useApp();
  return (
    <div className="lang" role="group" aria-label={tr('language')} data-testid="lang-switch">
      {LANGS.map((l) => (
        <button key={l} type="button" aria-pressed={lang === l} data-testid={`lang-${l}`} onClick={() => setLang(l)}>
          {l.toUpperCase()}
        </button>
      ))}
      {langFailed && (
        <p role="alert" data-testid="lang-error">
          {tr('langSaveFailed')}
        </p>
      )}
    </div>
  );
}

const CABINET: Key = 'cabinetTitle';

/** Э10 Главный экран: плитки в группах «Из коробки» и «Закреплено вами»; без лент (Т04.07), без шапки и подвала (Т04.15). */
export function HomeScreen(): ReactNode {
  const { tr, tiles, saveOrder } = useApp();
  const answers = useNotifications().counters?.answers ?? 0;
  const [undo, setUndo] = useState<{ id: TileId; index: number } | null>(null);
  const groups: { key: Key; group: Tile['group'] }[] = [
    { key: 'groupBuiltin', group: 'builtin' },
    { key: 'groupPinned', group: 'pinned' },
  ];
  return (
    <Page testId="home" title={tr('homeTitle')}>
      <LangSwitch />
      {groups.map(({ key, group }) => {
        const list = tiles.filter((x) => x.group === group);
        if (list.length === 0) return null;
        return (
          <section key={group} className="tile-group" data-testid={`tiles-group-${group}`}>
            <h2>{tr(key)}</h2>
            <ul className="tiles">
              {list.map((x) => (
                <li key={x.id} className="tile">
                  <Link to={TILE_TARGET[x.id]} className="tile-link" testId={x.group === 'pinned' ? `tile-pinned-${x.id}` : `tile-${x.id}`}>
                    {tr(`tile_${x.id}`)}
                    {/* Правило счётчиков: плитка кабинета считает непрочитанные ответы (#247 7944389002 п. 4). */}
                    {x.id === 'cabinet' && answers > 0 && (
                      <span className="unread" data-testid="tile-unread" data-count={answers}>
                        {capped(answers)}
                      </span>
                    )}
                  </Link>
                  {x.removable && (
                    <button
                      type="button"
                      className="tile-unpin"
                      aria-label={`${tr('unpin')}: ${tr(`tile_${x.id}`)}`}
                      data-testid={`unpin-${x.id}`}
                      onClick={() => {
                        const index = tiles.indexOf(x);
                        void saveOrder(remove(tiles, x.id)).then((ok) => {
                          if (ok) setUndo({ id: x.id, index });
                        });
                      }}
                    >
                      ✕
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      {undo && (
        <p className="toast" role="status" data-testid="unpinned-row">
          {tr('unpinned')} ·{' '}
          <button
            type="button"
            data-testid="unpin-restore"
            onClick={() => {
              void saveOrder(restoreAt(tiles, undo.id, undo.index)).then((ok) => {
                if (ok) setUndo(null);
              });
            }}
          >
            {tr('restore')}
          </button>
        </p>
      )}
      <Link to="/home/tiles" className="action" testId="customize-tiles">
        {tr('customizeTiles')}
      </Link>
    </Page>
  );
}

/** Э11 Настройка главного экрана: добавить, переставить, убрать свою; плитки из коробки не убираются. */
export function TilesScreen(): ReactNode {
  const { tr, tiles, saveOrder } = useApp();
  const [menu, setMenu] = useState<TileId | null>(null);
  const candidates = addable(tiles);
  const groups: { key: Key; group: Tile['group'] }[] = [
    { key: 'groupBuiltin', group: 'builtin' },
    { key: 'groupPinned', group: 'pinned' },
  ];
  const apply = (order: TileId[]): void => {
    setMenu(null);
    void saveOrder(order);
  };
  return (
    <Page
      testId="screen-tiles"
      title={tr('tilesTitle')}
      back={{
        fallback: '/cabinet/settings',
        crumbs: [
          { label: CABINET, to: '/cabinet' },
          { label: 'settingsTitle', to: '/cabinet/settings' },
          { label: 'tilesTitle' },
        ],
      }}
    >
      <div className="tiles-edit">
        <div>
          {groups.map(({ key, group }) => {
            const list = tiles.filter((x) => x.group === group);
            if (list.length === 0) return null;
            return (
              <section key={group} className="tile-group" data-testid={`edit-group-${group}`}>
                <h2>{tr(key)}</h2>
                <ul className="tiles">
                  {list.map((x) => (
                    <li key={x.id} className="tile editing" data-testid={`edit-tile-${x.id}`}>
                      <span className="tile-name">{tr(`tile_${x.id}`)}</span>
                      <button
                        type="button"
                        aria-expanded={menu === x.id}
                        aria-label={`${tr('tileMenu')}: ${tr(`tile_${x.id}`)}`}
                        data-testid={`tile-menu-${x.id}`}
                        onClick={() => setMenu(menu === x.id ? null : x.id)}
                      >
                        ⋯
                      </button>
                      {menu === x.id && (
                        <div className="menu" role="menu" data-testid="tile-menu-list">
                          <button type="button" role="menuitem" data-testid="tile-menu-move-left" onClick={() => apply(move(tiles, x.id, -1))}>
                            {tr('moveLeft')}
                          </button>
                          <button type="button" role="menuitem" data-testid="tile-menu-move-right" onClick={() => apply(move(tiles, x.id, 1))}>
                            {tr('moveRight')}
                          </button>
                          {x.removable ? (
                            <button type="button" role="menuitem" data-testid="tile-menu-remove" onClick={() => apply(remove(tiles, x.id))}>
                              {tr('remove')}
                            </button>
                          ) : (
                            <span className="hint" data-testid="menu-builtin-hint">
                              {tr('builtinHint')}
                            </span>
                          )}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
        </div>
        <aside className="add-list" data-testid="add-tile">
          <h2>{tr('addTile')}</h2>
          {candidates.length === 0 ? (
            <p>{tr('nothingToAdd')}</p>
          ) : (
            <ul>
              {candidates.map((id) => (
                <li key={id}>
                  <button type="button" data-testid={`tiles-add-${id}`} onClick={() => apply(add(tiles, id))}>
                    {tr(`tile_${id}`)}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </aside>
      </div>
      <div className="actions">
        <button type="button" className="primary" data-testid="tiles-done" onClick={() => navigate('/home')}>
          {tr('done')}
        </button>
        <Link to="/cabinet/settings" testId="tiles-back-to-settings">
          {tr('backToSettings')}
        </Link>
      </div>
    </Page>
  );
}

/** Э20 Мой кабинет: четыре зоны — стол, комп, полка, настройки; входа в базу нет (Т04.28). */
export function CabinetScreen(): ReactNode {
  const { tr } = useApp();
  const answers = useNotifications().counters?.answers ?? 0;
  return (
    <Page testId="cabinet" title={tr('cabinetTitle')} back={{ fallback: '/home', crumbs: [{ label: CABINET }] }}>
      <div className="room">
        <Link to={DESK_PATH} className="zone zone-desk" testId="cabinet-desk">
          <strong>{tr('zoneDesk')}</strong>
          <span>{answers > 0 ? `${tr('deskNew')}: ${capped(answers)}` : tr('deskEmpty')}</span>
        </Link>
        <Link to="/cabinet/comp" className="zone" testId="cabinet-comp">
          <strong>{tr('zoneComp')}</strong>
        </Link>
        <Link to="/cabinet/shelf" className="zone" testId="cabinet-shelf">
          <strong>{tr('zoneShelf')}</strong>
        </Link>
        <Link to="/cabinet/settings" className="zone" testId="cabinet-settings">
          <strong>{tr('zoneSettings')}</strong>
        </Link>
      </div>
    </Page>
  );
}

/** Э50 Полка: сохранённые скиллы — пока пустой список с местом для них (Т04.26). */
export function ShelfScreen(): ReactNode {
  const { tr } = useApp();
  return (
    <Page
      testId="screen-shelf"
      title={tr('shelfTitle')}
      back={{ fallback: '/cabinet', crumbs: [{ label: CABINET, to: '/cabinet' }, { label: 'shelfTitle' }] }}
    >
      <section className="shelf" data-testid="shelf-skills">
        <h2>{tr('shelfSkills')}</h2>
        <ul className="list" data-testid="shelf-skills-list" />
        <p className="empty" data-testid="shelf-skills-empty">
          {tr('shelfSkillsEmpty')}
        </p>
      </section>
      <Link to="/cabinet" testId="shelf-back-to-cabinet">
        {tr('backToCabinet')}
      </Link>
    </Page>
  );
}

/**
 * Ряд вкладок настроек (карточка 3.3, договор #185 7904791672): вкладка не уводит со страницы — заголовок и ряд
 * на месте, меняется только содержимое; переход по вкладке не добавляет шаг в историю («← Назад» — туда, откуда пришёл).
 */
function SettingsTabs({ tab }: { tab: SettingsTab }): ReactNode {
  const { tr } = useApp();
  const tabs: { id: SettingsTab; to: string; label: Key }[] = [
    { id: 'general', to: '/cabinet/settings', label: 'settingsTabGeneral' },
    { id: 'models', to: MODELS_PATH, label: 'settingsTabModels' },
  ];
  return (
    <nav className="tabs" role="tablist" aria-label={tr('settingsTabs')}>
      {tabs.map((x) => (
        <a
          key={x.id}
          href={x.to}
          role="tab"
          aria-selected={tab === x.id}
          aria-current={tab === x.id ? 'page' : undefined}
          data-testid={`settings-tab-${x.id}`}
          onClick={(e) => {
            if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
            e.preventDefault();
            if (tab !== x.id) replace(x.to);
          }}
        >
          {tr(x.label)}
        </a>
      ))}
    </nav>
  );
}

export type SettingsTab = 'general' | 'models';

/** Э95 Настройки кабинета: открываются из кабинета (Т04.27); язык, главный экран и смена своего пароля (Т03.16). Вкладка «Модели» — карточка 3.3. */
export function SettingsScreen({ tab = 'general' }: { tab?: SettingsTab }): ReactNode {
  const { tr } = useApp();
  return (
    <Page
      testId="cabinet-settings-page"
      title={tr('settingsTitle')}
      back={{ fallback: '/cabinet', crumbs: [{ label: CABINET, to: '/cabinet' }, { label: 'settingsTitle' }] }}
    >
      <SettingsTabs tab={tab} />
      {tab === 'models' ? <LlmConnectionsTab /> : <GeneralSettings />}
    </Page>
  );
}

/** Вкладка «Общие»: язык, главный экран, пароль, «Выйти» внизу. */
function GeneralSettings(): ReactNode {
  const { tr } = useApp();
  const [logoutFailed, setLogoutFailed] = useState(false);
  const logout = async (): Promise<void> => {
    setLogoutFailed(false);
    const result = await signOut();
    // Полная загрузка экрана входа: состояние вошедшего на странице не остаётся.
    if (result.ok) window.location.assign(LOGIN_PATH);
    else setLogoutFailed(true);
  };
  return (
    <>
      <section className="block">
        <h2>{tr('language')}</h2>
        <LangSwitch />
      </section>
      <section className="block">
        <Link to="/home/tiles" testId="settings-home-screen">
          {tr('settingsHome')}
        </Link>
      </section>
      <PasswordChangeBlock />
      <Link to="/cabinet" testId="settings-back-to-cabinet">
        {tr('backToCabinet')}
      </Link>
      {/* «Выйти» — только внизу настроек, не в меню в углу (Э95). */}
      <section className="block settings-logout">
        <button type="button" data-testid="settings-logout" onClick={() => void logout()}>
          {tr('logout')}
        </button>
        {logoutFailed && (
          <p role="alert" data-testid="logout-error">
            {tr('logoutFailed')}
          </p>
        )}
      </section>
    </>
  );
}

const ROOM_GROUPS: { key: Key; rooms: string[] }[] = [
  { key: 'systemGroupPeople', rooms: ['people', 'roles', 'baseAccess', 'security'] },
  { key: 'systemGroupHow', rooms: ['services', 'serviceProcesses', 'systemAgents', 'data'] },
  { key: 'systemGroupOrder', rooms: ['trash', 'journal', 'appearance'] },
];

/** Комнаты, у которых уже есть свой экран; остальные ведут на честную заглушку. */
const ROOM_PAGES: Record<string, string> = {
  people: '/system/people', // Э81, карточка 1.4
  roles: '/system/roles', // Э82, карточка 5.3
  baseAccess: '/system/access', // Э83, карточка 5.3
  security: '/system/security', // Э88, карточка 1.8
  services: '/system/services', // Э84, карточка 1.8 (почта — карточка 1.4)
  appearance: '/system/appearance', // Э89, карточка 1.6
  journal: '/system/journal', // Э87, карточка 2.2
  data: '/system/data', // Э90, карточка 2.5э
};

/** Метки комнат по договору с тестировщиком, где он отличается от system-room-<комната> (#131). */
const ROOM_TEST_IDS: Record<string, string> = {
  data: 'system-data-link',
};

/** Э80 Система: комнаты раздела в трёх группах, номер версии (Т01.18); настройки Системы — отсюда (Т04.29). */
export function SystemScreen(): ReactNode {
  const { tr, me } = useApp();
  // Роль с правом «задавать доступ» приходит сюда за одной комнатой; остальные открыты только Мастеру (5.3, решение 7948821147).
  const groups = me.canOpenSystem ? ROOM_GROUPS : ROOM_GROUPS.map((g) => ({ ...g, rooms: g.rooms.filter((r) => r === 'baseAccess') })).filter((g) => g.rooms.length > 0);
  return (
    <Page testId="system-section" title={tr('systemTitle')} back={{ fallback: '/home', crumbs: [{ label: 'systemTitle' }] }}>
      {groups.map((g) => (
        <section key={g.key} className="room-group">
          <h2>{tr(g.key)}</h2>
          <ul className="list">
            {g.rooms.map((r) => (
              <li key={r}>
                <Link to={ROOM_PAGES[r] ?? `/stub/system-${r}`} testId={ROOM_TEST_IDS[r] ?? `system-room-${r}`}>
                  {tr(`room_${r}` as Key)}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ))}
      {me.canOpenSystem && (
        <p className="version" data-testid="system-version">
          {tr('systemVersion')}: <code>{me.version}</code>
        </p>
      )}
    </Page>
  );
}

/** Честные заглушки разделов: только название и возврат (решение тимлида по карточке 1.5). */
export const STUBS: Record<string, { title: Key; parent?: { label: Key; to: string } }> = {
  knowledge: { title: 'tile_knowledge' },
  // Поиск (Э65) — пункт нижней полосы на телефоне (Э99); сам экран — в другом этапе.
  search: { title: 'search' },
  chats: { title: 'compChats', parent: { label: 'compTitle', to: '/cabinet/comp' } },
  projects: { title: 'compProjects', parent: { label: 'compTitle', to: '/cabinet/comp' } },
  processes: { title: 'compProcesses', parent: { label: 'compTitle', to: '/cabinet/comp' } },
  ...Object.fromEntries(
    ROOM_GROUPS.flatMap((g) => g.rooms)
      .filter((r) => !(r in ROOM_PAGES))
      .map((r) => [`system-${r}`, { title: `room_${r}` as Key, parent: { label: 'systemTitle' as Key, to: '/system' } }]),
  ),
};

export function StubScreen(props: { name: string }): ReactNode {
  const { tr } = useApp();
  const stub = STUBS[props.name];
  if (!stub) {
    return (
      <Page testId="screen-stub-missing" title={tr('stubNotFound')} back={{ fallback: '/home', crumbs: [{ label: 'homeTitle', to: '/home' }] }}>
        <Link to="/home" testId="stub-home">
          {tr('homeTitle')}
        </Link>
      </Page>
    );
  }
  const crumbs = stub.parent ? [stub.parent, { label: stub.title }] : [{ label: stub.title }];
  return (
    <Page testId={`screen-stub-${props.name}`} titleTestId="stub-title" title={tr(stub.title)} back={{ fallback: stub.parent?.to ?? '/home', crumbs }}>
      {null}
    </Page>
  );
}

const MAX_LOGO = 512 * 1024;

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''));
    reader.onerror = () => reject(reader.error ?? new Error('read'));
    reader.readAsDataURL(file);
  });
}

/**
 * Э89 Оформление, язык (без «правил пользования» — другие этапы; без «Взять из брендбука» — артефактов ещё нет).
 * Мастер задаёт цвета и логотип (Т04.19) и язык встречи (Т04.22).
 */
export function AppearanceScreen(): ReactNode {
  const { tr, brand, setBrand } = useApp();
  const [language, setLanguage] = useState<Lang>(brand.language);
  // Без заданного цвета поле показывает текущее значение токена --brand-primary.
  const [primary, setPrimary] = useState(
    () => brand.primary ?? getComputedStyle(document.documentElement).getPropertyValue('--brand-primary').trim(),
  );
  // Цвет уходит на сервер, только если Мастер его менял: иначе сохранение логотипа закрепило бы цвет по умолчанию.
  const [colorChanged, setColorChanged] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [status, setStatus] = useState<'idle' | 'saved' | Key>('idle');
  const edited = useRef(false);

  // Один раз при открытии: свои данные экран берёт запросом, который сервер пускает только с правом (Т11.03);
  // открытый /api/brand — для экрана входа.
  useEffect(() => {
    let alive = true;
    getAppearance()
      .then((b) => {
        if (!alive) return;
        // Мастер уже что-то поменял или сохранил до ответа — ответ ничего не перетирает.
        if (edited.current) return;
        setBrand(b);
        setLanguage(b.language);
        if (b.primary) setPrimary(b.primary);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const save = async (input: Parameters<typeof putAppearance>[0]): Promise<boolean> => {
    edited.current = true;
    setStatus('idle');
    try {
      setBrand(await putAppearance(input));
      setStatus('saved');
      return true;
    } catch (err) {
      setStatus(err instanceof ApiError && err.code === 'logo-too-large' ? 'appearanceLogoTooLarge' : 'appearanceRejected');
      return false;
    }
  };

  const saveBrand = async (): Promise<void> => {
    const color = colorChanged ? { primary } : {};
    if (!file) {
      if (await save(color)) setColorChanged(false);
      return;
    }
    if (file.size > MAX_LOGO) return setStatus('appearanceLogoTooLarge');
    const type = file.type === 'image/png' || file.type === 'image/svg+xml' ? file.type : null;
    if (!type) return setStatus('appearanceLogoType');
    if (await save({ ...color, logo: { type, data: await readBase64(file) } })) setColorChanged(false);
  };

  // Сброс цвета компании: на сервере primary = null, на экране снова цвет по умолчанию из стиля.
  const resetColor = async (): Promise<void> => {
    if (!(await save({ primary: null }))) return;
    const root = document.documentElement;
    root.style.removeProperty('--brand-primary');
    setPrimary(getComputedStyle(root).getPropertyValue('--brand-primary').trim());
    setColorChanged(false);
  };

  return (
    <Page
      testId="appearance-page"
      title={tr('appearanceTitle')}
      back={{ fallback: '/system', crumbs: [{ label: 'systemTitle', to: '/system' }, { label: 'appearanceTitle' }] }}
    >
      <section className="block">
        <h2>{tr('appearanceBrand')}</h2>
        <label className="field">
          <span>{tr('appearanceColor')}</span>
          <input
            type="color"
            value={primary}
            data-testid="appearance-color-primary"
            onChange={(e) => {
              edited.current = true;
              setPrimary(e.target.value);
              setColorChanged(true);
            }}
          />
        </label>
        {brand.primary !== null && (
          <button type="button" data-testid="appearance-color-reset" onClick={() => void resetColor()}>
            {tr('appearanceColorReset')}
          </button>
        )}
        <label className="field">
          <span>{tr('appearanceLogo')}</span>
          <input
            type="file"
            accept="image/png,image/svg+xml"
            data-testid="appearance-logo"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />
        </label>
        <button type="button" className="primary" data-testid="appearance-save" onClick={() => void saveBrand()}>
          {tr('save')}
        </button>
      </section>
      <section className="block">
        <h2>{tr('appearanceLanguage')}</h2>
        <p className="hint">{tr('appearanceLanguageHint')}</p>
        <select
          aria-label={tr('appearanceLanguage')}
          value={language}
          data-testid="appearance-language"
          onChange={(e) => {
            if (isLang(e.target.value)) {
              edited.current = true;
              setLanguage(e.target.value);
            }
          }}
        >
          {LANGS.map((l) => (
            <option key={l} value={l}>
              {tr(`langName_${l}`)}
            </option>
          ))}
        </select>{' '}
        <button type="button" data-testid="appearance-language-save" onClick={() => void save({ language })}>
          {tr('save')}
        </button>
      </section>
      {status === 'saved' && (
        <p role="status" data-testid="appearance-saved">
          {tr('saved')}
        </p>
      )}
      {status !== 'saved' && status !== 'idle' && (
        <p role="alert" data-testid="appearance-error">
          {tr(status)}
        </p>
      )}
      <Link to="/system" testId="appearance-back-to-system">
        {tr('backToSystem')}
      </Link>
    </Page>
  );
}
