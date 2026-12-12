import { useState, type ReactNode } from 'react';
import { useApp } from './app-context';
import { LANGS, type Key } from './i18n';
import { Link, Page } from './layout';
import { navigate } from './router';
import { add, addable, move, remove, restoreAt, TILE_TARGET, type Tile, type TileId } from './tiles';

/** Переключатель EN / UK (Э10 в углу; Э95 «язык»). */
function LangSwitch(): ReactNode {
  const { lang, setLang, tr } = useApp();
  return (
    <div className="lang" role="group" aria-label={tr('language')} data-testid="lang-switch">
      {LANGS.map((l) => (
        <button
          key={l}
          type="button"
          aria-pressed={lang === l}
          data-testid={`lang-${l}`}
          onClick={() => setLang(l)}
        >
          {l.toUpperCase()}
        </button>
      ))}
    </div>
  );
}

const CABINET: Key = 'cabinetTitle';

/** Э10 Главный экран: плитки в группах «Из коробки» и «Закреплено вами»; без лент (Т04.07), без шапки и подвала (Т04.15). */
export function HomeScreen(): ReactNode {
  const { tr, tiles, saveOrder } = useApp();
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
                  </Link>
                  {x.removable && (
                    <button
                      type="button"
                      className="tile-unpin"
                      aria-label={`${tr('unpin')}: ${tr(`tile_${x.id}`)}`}
                      data-testid={`unpin-${x.id}`}
                      onClick={() => {
                        setUndo({ id: x.id, index: tiles.indexOf(x) });
                        void saveOrder(remove(tiles, x.id));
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
              void saveOrder(restoreAt(tiles, undo.id, undo.index));
              setUndo(null);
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
  return (
    <Page testId="cabinet" title={tr('cabinetTitle')} back={{ fallback: '/home', crumbs: [{ label: CABINET }] }}>
      <div className="room">
        <Link to="/stub/desk" className="zone zone-desk" testId="cabinet-desk">
          <strong>{tr('zoneDesk')}</strong>
          <span>{tr('zoneDeskEmpty')}</span>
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

/** Э23 Комп (пока заглушка с входами): общие чаты, проекты, создание процессов ведут на заглушки разделов (Т04.24). */
export function CompScreen(): ReactNode {
  const { tr } = useApp();
  return (
    <Page
      testId="screen-comp"
      title={tr('compTitle')}
      back={{ fallback: '/cabinet', crumbs: [{ label: CABINET, to: '/cabinet' }, { label: 'compTitle' }] }}
    >
      <ul className="list">
        <li>
          <Link to="/stub/chats" testId="comp-shared-chats">
            {tr('compChats')}
          </Link>
        </li>
        <li>
          <Link to="/stub/projects" testId="comp-projects">
            {tr('compProjects')}
          </Link>
        </li>
        <li>
          <Link to="/stub/processes" testId="comp-create-process">
            {tr('compProcesses')}
          </Link>
        </li>
      </ul>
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

/** Э95 Настройки кабинета: открываются из кабинета (Т04.27); сейчас язык и главный экран. */
export function SettingsScreen(): ReactNode {
  const { tr } = useApp();
  return (
    <Page
      testId="cabinet-settings-page"
      title={tr('settingsTitle')}
      back={{ fallback: '/cabinet', crumbs: [{ label: CABINET, to: '/cabinet' }, { label: 'settingsTitle' }] }}
    >
      <section className="block">
        <h2>{tr('language')}</h2>
        <LangSwitch />
      </section>
      <section className="block">
        <Link to="/home/tiles" testId="settings-home-screen">
          {tr('settingsHome')}
        </Link>
      </section>
      <Link to="/cabinet" testId="settings-back-to-cabinet">
        {tr('backToCabinet')}
      </Link>
    </Page>
  );
}

const ROOM_GROUPS: { key: Key; rooms: string[] }[] = [
  { key: 'systemGroupPeople', rooms: ['people', 'roles', 'baseAccess', 'security'] },
  { key: 'systemGroupHow', rooms: ['services', 'serviceProcesses', 'systemAgents', 'data'] },
  { key: 'systemGroupOrder', rooms: ['trash', 'journal', 'appearance'] },
];

/** Э80 Система: комнаты раздела в трёх группах, номер версии (Т01.18); настройки Системы — отсюда (Т04.29). */
export function SystemScreen(): ReactNode {
  const { tr, me } = useApp();
  return (
    <Page testId="system-section" title={tr('systemTitle')} back={{ fallback: '/home', crumbs: [{ label: 'systemTitle' }] }}>
      {ROOM_GROUPS.map((g) => (
        <section key={g.key} className="room-group">
          <h2>{tr(g.key)}</h2>
          <ul className="list">
            {g.rooms.map((r) => (
              <li key={r}>
                <Link to={`/stub/system-${r}`} testId={`system-room-${r}`}>
                  {tr(`room_${r}` as Key)}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ))}
      <p className="version" data-testid="system-installed-version">
        {tr('systemVersion')}: <code>{me.version}</code>
      </p>
    </Page>
  );
}

/** Честные заглушки разделов: только название и возврат (решение тимлида по карточке 1.5). */
export const STUBS: Record<string, { title: Key; parent?: { label: Key; to: string } }> = {
  knowledge: { title: 'tile_knowledge' },
  desk: { title: 'tile_desk', parent: { label: CABINET, to: '/cabinet' } },
  chats: { title: 'compChats', parent: { label: 'compTitle', to: '/cabinet/comp' } },
  projects: { title: 'compProjects', parent: { label: 'compTitle', to: '/cabinet/comp' } },
  processes: { title: 'compProcesses', parent: { label: 'compTitle', to: '/cabinet/comp' } },
  ...Object.fromEntries(
    ROOM_GROUPS.flatMap((g) => g.rooms).map((r) => [
      `system-${r}`,
      { title: `room_${r}` as Key, parent: { label: 'systemTitle' as Key, to: '/system' } },
    ]),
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
