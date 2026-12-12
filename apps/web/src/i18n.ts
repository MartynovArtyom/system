/**
 * Словарь интерфейса: все строки только отсюда (решение тимлида по карточке 1.5),
 * чтобы язык и оформление (карточка 1.6) ничего не переписывали. Языки — EN и UK (два языка по умолчанию, решение Артёма 08.12).
 * Названия разделов рабочие, как в UX-документе.
 */
export const LANGS = ['en', 'uk'] as const;
export type Lang = (typeof LANGS)[number];

const dict = {
  appName: { en: 'System', uk: 'Система' },
  loading: { en: 'Loading…', uk: 'Завантаження…' },
  notSignedIn: { en: 'You are not signed in.', uk: 'Ви не увійшли.' },
  loadError: { en: 'Could not load. Try again.', uk: 'Не вдалося завантажити. Спробуйте ще раз.' },
  retry: { en: 'Try again', uk: 'Спробувати ще раз' },

  // Коридор и возврат (UX: «Общие элементы»)
  corridor: { en: 'Corridor', uk: 'Коридор' },
  home: { en: 'Home', uk: 'Додому' },
  pinnedByYou: { en: 'Pinned by you', uk: 'Закріплено вами' },
  settings: { en: 'Settings', uk: 'Налаштування' },
  back: { en: '← Back', uk: '← Назад' },
  path: { en: 'Path', uk: 'Шлях' },

  // Э10
  homeTitle: { en: 'Home', uk: 'Головний екран' },
  groupBuiltin: { en: 'Out of the box', uk: 'З коробки' },
  groupPinned: { en: 'Pinned by you', uk: 'Закріплено вами' },
  unpin: { en: 'Unpin', uk: 'Відкріпити' },
  unpinned: { en: 'Unpinned', uk: 'Відкріплено' },
  restore: { en: 'Restore', uk: 'Повернути' },
  customizeTiles: { en: 'Customize tiles', uk: 'Налаштувати плитки' },
  language: { en: 'Language', uk: 'Мова' },

  // Плитки и разделы
  tile_cabinet: { en: 'My cabinet', uk: 'Мій кабінет' },
  tile_knowledge: { en: 'Knowledge base', uk: 'База знань' },
  tile_system: { en: 'System', uk: 'Система' },
  tile_desk: { en: 'Desk', uk: 'Стіл' },
  tile_comp: { en: 'Computer', uk: 'Комп' },
  tile_shelf: { en: 'Shelf', uk: 'Полиця' },
  tile_projects: { en: 'Projects', uk: 'Проєкти' },
  tile_chats: { en: 'Chats/agents', uk: 'Чати/агенти' },
  tile_processes: { en: 'Processes', uk: 'Процеси' },

  // Э11
  tilesTitle: { en: 'Customize home screen', uk: 'Налаштування головного екрана' },
  addTile: { en: 'Add tile', uk: 'Додати плитку' },
  nothingToAdd: { en: 'Everything is already added.', uk: 'Усе вже додано.' },
  tileMenu: { en: 'Tile menu', uk: 'Меню плитки' },
  moveLeft: { en: 'Move left', uk: 'Перемістити ліворуч' },
  moveRight: { en: 'Move right', uk: 'Перемістити праворуч' },
  remove: { en: 'Remove', uk: 'Прибрати' },
  builtinHint: { en: 'This is an out-of-the-box tile', uk: 'Це плитка з коробки' },
  done: { en: 'Done', uk: 'Готово' },
  backToSettings: { en: 'Back to settings', uk: 'Назад до налаштувань' },

  // Э20
  cabinetTitle: { en: 'My cabinet', uk: 'Мій кабінет' },
  zoneDesk: { en: 'Desk', uk: 'Стіл' },
  zoneDeskEmpty: { en: 'No new reports', uk: 'Нових звітів немає' },
  zoneComp: { en: 'Computer', uk: 'Комп' },
  zoneShelf: { en: 'Shelf', uk: 'Полиця' },
  zoneSettings: { en: 'Settings', uk: 'Налаштування' },
  backToCabinet: { en: 'Back to cabinet', uk: 'Назад у кабінет' },

  // Э23 (заглушка компа)
  compTitle: { en: 'Computer', uk: 'Комп' },
  compChats: { en: 'Shared chats', uk: 'Спільні чати' },
  compProjects: { en: 'Projects', uk: 'Проєкти' },
  compProcesses: { en: 'Process creation', uk: 'Створення процесів' },

  // Э50
  shelfTitle: { en: 'Shelf', uk: 'Полиця' },
  shelfSkills: { en: 'Skills', uk: 'Скіли' },
  shelfSkillsEmpty: { en: 'Your saved skills will appear here.', uk: 'Тут з’являться ваші збережені скіли.' },

  // Э95
  settingsTitle: { en: 'Cabinet settings', uk: 'Налаштування кабінету' },
  settingsHome: { en: 'Home screen', uk: 'Головний екран' },

  // Э80
  systemTitle: { en: 'System', uk: 'Система' },
  systemGroupPeople: { en: 'People and rights', uk: 'Люди і права' },
  systemGroupHow: { en: 'How the System works', uk: 'Як працює Система' },
  systemGroupOrder: { en: 'Order and look', uk: 'Порядок і вигляд' },
  room_people: { en: 'People', uk: 'Люди' },
  room_roles: { en: 'Roles', uk: 'Ролі' },
  room_baseAccess: { en: 'Base access', uk: 'Доступ до бази' },
  room_security: { en: 'Security', uk: 'Безпека' },
  room_services: { en: 'Third-party services', uk: 'Сторонні сервіси' },
  room_serviceProcesses: { en: 'Service processes', uk: 'Службові процеси' },
  room_systemAgents: { en: 'System agents', uk: 'Агенти Системи' },
  room_data: { en: 'Data', uk: 'Дані' },
  room_trash: { en: 'Trash', uk: 'Кошик' },
  room_journal: { en: 'Journal', uk: 'Журнал' },
  room_appearance: { en: 'Appearance', uk: 'Оформлення' },
  systemVersion: { en: 'Installed version', uk: 'Встановлена версія' },

  // Заглушка раздела
  stubNotFound: { en: 'No such section.', uk: 'Такого розділу немає.' },
} as const satisfies Record<string, Record<Lang, string>>;

export type Key = keyof typeof dict;

export function t(lang: Lang, key: Key): string {
  return dict[key][lang];
}

export function isKey(value: string): value is Key {
  return Object.hasOwn(dict, value);
}

export function isLang(value: unknown): value is Lang {
  return value === 'en' || value === 'uk';
}

/** Все ключи словаря — для проверки, что у каждого есть оба языка. */
export const KEYS = Object.keys(dict) as Key[];
export function entry(key: Key): Record<Lang, string> {
  return dict[key];
}
