/**
 * Словарь интерфейса: все строки только отсюда (решение тимлида по карточке 1.5),
 * чтобы язык и оформление (карточка 1.6) ничего не переписывали. Языки — EN и UK (два языка по умолчанию, решение Артёма 08.12).
 * Названия разделов рабочие, как в UX-документе.
 */
export const LANGS = ['en', 'uk'] as const;
export type Lang = (typeof LANGS)[number];

/** Ключ выбранного языка в браузере (до входа и для экранов входа). */
export const LANG_KEY = 'system-lang';

const dict = {
  appName: { en: 'System', uk: 'Система' },
  loading: { en: 'Loading…', uk: 'Завантаження…' },
  loadError: { en: 'Could not load. Try again.', uk: 'Не вдалося завантажити. Спробуйте ще раз.' },
  retry: { en: 'Try again', uk: 'Спробувати ще раз' },
  saveFailed: { en: 'The change was not saved. Try again.', uk: 'Зміну не збережено. Спробуйте ще раз.' },

  // Коридор и возврат (UX: «Общие элементы»)
  corridor: { en: 'Corridor', uk: 'Коридор' },
  home: { en: 'Home', uk: 'Додому' },
  pinnedByYou: { en: 'Pinned by you', uk: 'Закріплено вами' },
  pinned: { en: 'Pinned', uk: 'Закріплене' },
  pinnedEmpty: { en: 'Nothing pinned yet', uk: 'Поки нічого не закріплено' },
  search: { en: 'Search', uk: 'Пошук' },
  notifications: { en: 'Notifications', uk: 'Сповіщення' },
  close: { en: 'Close', uk: 'Закрити' },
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
  tile_project: { en: 'Project', uk: 'Проєкт' },
  tile_agent: { en: 'Chat/agent', uk: 'Чат/агент' },
  tile_process: { en: 'Process', uk: 'Процес' },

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

  // Э89
  appearanceTitle: { en: 'Appearance and language', uk: 'Оформлення і мова' },
  appearanceBrand: { en: 'Appearance', uk: 'Оформлення' },
  appearanceColor: { en: 'Main colour', uk: 'Основний колір' },
  appearanceColorReset: { en: 'Reset to default colour', uk: 'Повернути типовий колір' },
  appearanceLogo: { en: 'Logo (PNG or SVG, up to 512 KB)', uk: 'Логотип (PNG або SVG, до 512 КБ)' },
  appearanceLogoTooLarge: { en: 'The logo is larger than 512 KB.', uk: 'Логотип більший за 512 КБ.' },
  appearanceLogoType: { en: 'Only PNG or SVG.', uk: 'Лише PNG або SVG.' },
  appearanceRejected: { en: 'Not saved: the file or colour was not accepted.', uk: 'Не збережено: файл або колір не прийнято.' },
  appearanceLanguage: { en: 'Greeting language', uk: 'Мова зустрічі' },
  appearanceLanguageHint: {
    en: 'The sign-in screen and a new person’s first visit use this language until they choose their own.',
    uk: 'Цією мовою йдуть екран входу і перший вхід нової людини, доки вона не обере свою.',
  },
  langName_en: { en: 'English', uk: 'Англійська' },
  langName_uk: { en: 'Ukrainian', uk: 'Українська' },
  logout: { en: 'Sign out', uk: 'Вийти' },
  logoutFailed: { en: 'Could not sign out. Try again.', uk: 'Не вдалося вийти. Спробуйте ще раз.' },
  langSaveFailed: { en: 'Could not save the language. Try again.', uk: 'Не вдалося зберегти мову. Спробуйте ще раз.' },
  backToSystem: { en: 'Back to System', uk: 'Назад до Системи' },
  logoAlt: { en: 'Company logo', uk: 'Логотип компанії' },
  // Э87 Журнал (карточка 2.2)
  journalTitle: { en: 'Journal', uk: 'Журнал' },
  journalSearch: { en: 'Search the journal', uk: 'Пошук у журналі' },
  journalWho: { en: 'Who', uk: 'Хто' },
  journalWhoHint: { en: 'Email', uk: 'Пошта' },
  journalWhat: { en: 'What', uk: 'Що' },
  journalWhatAll: { en: 'All actions', uk: 'Усі дії' },
  journalFrom: { en: 'From', uk: 'Від' },
  journalTo: { en: 'To', uk: 'До' },
  journalApply: { en: 'Find', uk: 'Знайти' },
  journalReset: { en: 'Reset filters', uk: 'Скинути фільтри' },
  journalEmpty: { en: 'No entries match.', uk: 'Записів не знайдено.' },
  journalMore: { en: 'Show more', uk: 'Показати ще' },
  journalPick: { en: 'Select an entry to see the details.', uk: 'Виберіть запис, щоб побачити подробиці.' },
  journalWhen: { en: 'When', uk: 'Коли' },
  journalChange: { en: 'What changed', uk: 'Що змінилося' },
  journalVia: { en: 'Through', uk: 'Через' },
  journalObject: { en: 'Object', uk: "Об'єкт" },
  journalReadOnly: { en: 'The journal is view-only: entries cannot be changed.', uk: 'Журнал лише для перегляду: записи змінити не можна.' },
  journalNothing: { en: '(nothing)', uk: '(нічого)' },
  journalHidden: { en: '(hidden)', uk: '(приховано)' },
  // Закрытые списки журнала (коды в записи, фраза — здесь)
  'field.session': { en: 'Session', uk: 'Сеанс' },
  'field.sessions': { en: 'Sessions', uk: 'Сеанси' },
  'field.master': { en: 'Master', uk: 'Майстер' },
  'field.installer': { en: 'Installer', uk: 'Встановлювач' },
  'field.access': { en: 'Access', uk: 'Доступ' },
  'field.backup': { en: 'Recovery code', uk: 'Запасний код' },
  'field.reason': { en: 'Reason', uk: 'Причина' },
  'value.none': { en: 'none', uk: 'немає' },
  'value.open': { en: 'open', uk: 'відкрито' },
  'value.closed': { en: 'closed', uk: 'закрито' },
  'value.lost': { en: 'lost', uk: 'втрачено' },
  'value.recovering': { en: 'being recovered', uk: 'відновлюється' },
  'value.restored': { en: 'restored', uk: 'відновлено' },
  'value.valid': { en: 'valid', uk: 'чинний' },
  'value.replaced': { en: 'replaced', uk: 'замінено' },
  'value.wrong-email-or-password': { en: 'wrong email or password', uk: 'неправильна пошта або пароль' },
  'object.session': { en: 'Session', uk: 'Сеанс' },
  'object.installation': { en: 'Installation', uk: 'Встановлення' },
  'object.user': { en: 'Person', uk: 'Людина' },
  'field.invitee': { en: 'Invited address', uk: 'Запрошена адреса' },
  'field.invitation': { en: 'Invitation', uk: 'Запрошення' },
  'field.previous-invitation': { en: 'Previous invitation', uk: 'Попереднє запрошення' },
  'field.account': { en: 'Account', uk: 'Обліковий запис' },
  'field.mail-host': { en: 'Mail server', uk: 'Поштовий сервер' },
  'field.mail-port': { en: 'Port', uk: 'Порт' },
  'field.mail-user': { en: 'Mail user name', uk: "Ім'я користувача пошти" },
  'field.mail-from': { en: 'Sender address', uk: 'Адреса відправника' },
  'field.mail-certificate': { en: 'Server certificate', uk: 'Сертифікат сервера' },
  'field.mail-key': { en: 'Mail key', uk: 'Ключ пошти' },
  'field.second-step': { en: 'App code at sign-in', uk: 'Код із застосунку під час входу' },
  'field.google-client-id': { en: 'Google client ID', uk: 'Google client ID' },
  'field.google-secret': { en: 'Google client secret', uk: 'Секрет Google' },
  'field.microsoft-client-id': { en: 'Microsoft client ID', uk: 'Microsoft client ID' },
  'field.microsoft-secret': { en: 'Microsoft client secret', uk: 'Секрет Microsoft' },
  'value.wrong-login-code': { en: 'wrong app code', uk: 'неправильний код із застосунку' },
  'value.too-many-attempts': { en: 'too many attempts', uk: 'забагато спроб' },
  'value.used': { en: 'used', uk: 'використано' },
  'value.revoked': { en: 'revoked', uk: 'скасовано' },
  'value.created': { en: 'created', uk: 'створено' },
  'value.set': { en: 'set', uk: 'задано' },
  'value.on': { en: 'on', uk: 'увімкнено' },
  'value.off': { en: 'off', uk: 'вимкнено' },
  'value.en': { en: 'English', uk: 'Англійська' },
  'value.uk': { en: 'Ukrainian', uk: 'Українська' },
  'field.meeting-language': { en: 'Greeting language', uk: 'Мова зустрічі' },
  'field.brand-color': { en: 'Main colour', uk: 'Основний колір' },
  'field.logo': { en: 'Logo', uk: 'Логотип' },
  'object.invitation': { en: 'Invitation', uk: 'Запрошення' },
  'object.setting': { en: 'Setting', uk: 'Налаштування' },
  'setting.mail': { en: 'mail service', uk: 'поштовий сервіс' },
  'setting.login': { en: 'sign-in', uk: 'вхід' },
  'setting.login-google': { en: 'sign-in with Google', uk: 'вхід через Google' },
  'setting.login-microsoft': { en: 'sign-in with Microsoft', uk: 'вхід через Microsoft' },
  'setting.appearance': { en: 'language and appearance', uk: 'мова й оформлення' },
  'via.agent': { en: 'Agent', uk: 'Агент' },
  'via.process': { en: 'Process', uk: 'Процес' },
  'via.system': { en: 'System', uk: 'Система' },
  'action.install.completed': { en: 'Installation completed', uk: 'Встановлення завершено' },
  'action.auth.sign-in': { en: 'Signed in', uk: 'Вхід' },
  'action.auth.sign-out': { en: 'Signed out', uk: 'Вихід' },
  'action.auth.sign-in-failed': { en: 'Failed sign-in', uk: 'Невдалий вхід' },
  'action.invite.created': { en: 'Invitation created', uk: 'Запрошення створено' },
  'action.invite.accepted': { en: 'Invitation accepted', uk: 'Запрошення прийнято' },
  'action.settings.changed': { en: 'Installation setting changed', uk: 'Налаштування встановлення змінено' },
  'action.install.recovery-code-reissued': { en: 'Recovery code reissued during installation', uk: 'Запасний код перевипущено під час встановлення' },
  'action.auth.recovery-code-revoked': { en: 'Recovery code revoked and replaced', uk: 'Запасний код відкликано й замінено' },
  'action.auth.recovered': { en: 'Access recovered with the recovery code', uk: 'Доступ відновлено запасним кодом' },
  'action.thing.created': { en: 'Item created', uk: 'Річ створено' },
  'action.thing.changed': { en: 'Item changed', uk: 'Річ змінено' },
  'action.thing.access-granted': { en: 'Item shared', uk: 'Річчю поділилися' },
  'action.thing.access-revoked': { en: 'Access to item removed', uk: 'Доступ до речі забрано' },
  'action.category.created': { en: 'Category created', uk: 'Категорію створено' },
  'field.kind': { en: 'Kind', uk: 'Вид' },
  'field.title': { en: 'Title', uk: 'Назва' },
  'field.visibility': { en: 'Visibility', uk: 'Видимість' },
  'field.categories': { en: 'Categories', uk: 'Категорії' },
  'field.shared-with': { en: 'Shared with', uk: 'Поділилися з' },
  'field.name': { en: 'Name', uk: 'Назва' },
  'field.parent': { en: 'Parent category', uk: 'Батьківська категорія' },
  'value.record': { en: 'record', uk: 'запис' },
  'value.file': { en: 'file', uk: 'файл' },
  'value.chat': { en: 'chat', uk: 'чат' },
  'value.project': { en: 'project', uk: 'проєкт' },
  'value.process': { en: 'process', uk: 'процес' },
  'value.skill': { en: 'skill', uk: 'скіл' },
  'value.artifact': { en: 'artifact', uk: 'артефакт' },
  'value.agent': { en: 'agent', uk: 'агент' },
  'value.personal': { en: 'personal', uk: 'особисте' },
  'value.public': { en: 'public', uk: 'відкрите' },
  'value.hidden': { en: 'hidden', uk: 'приховане' },
  'object.thing': { en: 'Item', uk: 'Річ' },
  'object.category': { en: 'Category', uk: 'Категорія' },

  // Заглушка раздела
  stubNotFound: { en: 'No such section.', uk: 'Такого розділу немає.' },

  // Экраны входа (карточка 1.3: Э01, Э03, Э04); слов регистрации нет (Т03.07)
  error: { en: 'Something went wrong. Try again.', uk: 'Щось пішло не так. Спробуйте ще раз.' },
  tooMany: { en: 'Too many attempts. Wait a minute and try again.', uk: 'Забагато спроб. Зачекайте хвилину і спробуйте ще раз.' },
  email: { en: 'Email', uk: 'Пошта' },
  password: { en: 'Password', uk: 'Пароль' },
  passwordHint: { en: 'At least 12 characters.', uk: 'Щонайменше 12 символів.' },
  badEmail: { en: 'Enter a valid email.', uk: 'Введіть правильну пошту.' },
  badPassword: { en: 'The password must be at least 12 characters.', uk: 'Пароль має бути не коротшим за 12 символів.' },
  codeSaved: { en: 'I have saved the code', uk: 'Я зберіг код' },
  codeShownOnce: {
    en: 'Recovery code for the Master. It is shown only once: save it somewhere safe. It restores Master access if the password is lost.',
    uk: 'Запасний код Майстра. Його показано лише один раз: збережіть його в надійному місці. Він повертає доступ Майстра, якщо пароль втрачено.',
  },

  // Э01 Вход
  loginTitle: { en: 'Sign in', uk: 'Вхід' },
  loginSubmit: { en: 'Sign in', uk: 'Увійти' },
  loginError: { en: 'Wrong email or password.', uk: 'Неправильна пошта або пароль.' },
  loginRecover: { en: 'Restore Master access', uk: 'Відновити доступ Майстра' },

  // Э03 Восстановление доступа Мастера кодом
  recoverTitle: { en: 'Restore Master access', uk: 'Відновлення доступу Майстра' },
  recoverCode: { en: 'Recovery code', uk: 'Запасний код' },
  recoverCheck: { en: 'Check', uk: 'Перевірити' },
  recoverError: { en: 'The code is wrong.', uk: 'Код неправильний.' },
  recoverRestored: { en: 'Access restored. Set a new password.', uk: 'Доступ повернуто. Задайте новий пароль.' },
  recoverNewCode: {
    en: 'Your new recovery code. The old one no longer works. It is shown only once: save it.',
    uk: 'Ваш новий запасний код. Старий більше не діє. Його показано лише один раз: збережіть його.',
  },
  recoverNewPassword: { en: 'New password', uk: 'Новий пароль' },
  recoverSetPassword: { en: 'Set new password', uk: 'Задати новий пароль' },
  recoverExpired: { en: 'Time is up. Enter the new recovery code again.', uk: 'Час минув. Введіть новий запасний код ще раз.' },
  backToLogin: { en: 'Back to sign in', uk: 'Назад до входу' },

  // Э04 Установщик
  installTitle: { en: 'Installation', uk: 'Встановлення' },
  installStepMaster: { en: 'Step 1 of 3: Master', uk: 'Крок 1 з 3: Майстер' },
  installStepCode: { en: 'Step 2 of 3: recovery code', uk: 'Крок 2 з 3: запасний код' },
  installStepDone: { en: 'Step 3 of 3: done', uk: 'Крок 3 з 3: готово' },
  installCreate: { en: 'Create Master', uk: 'Створити Майстра' },
  installNext: { en: 'Next', uk: 'Далі' },
  installDone: { en: 'The System is installed. The Master can sign in.', uk: 'Систему встановлено. Майстер може увійти.' },
  installGoLogin: { en: 'Go to sign in', uk: 'Перейти до входу' },
  installClosed: { en: 'The System is already installed.', uk: 'Систему вже встановлено.' },
  // Э81 Люди, Э84 Сторонние сервисы → «Почтовый сервис», Э02 Принятие приглашения (карточка 1.4)
  peopleTitle: { en: 'People', uk: 'Люди' },
  peopleList: { en: 'People in the System', uk: 'Люди в Системі' },
  peopleMaster: { en: 'Master', uk: 'Майстер' },
  peoplePending: { en: 'Invitations waiting', uk: 'Запрошення очікують' },
  peoplePendingUntil: { en: 'valid until', uk: 'діє до' },
  peopleInviteTitle: { en: 'Invite a person', uk: 'Запросити людину' },
  peopleInviteEmail: { en: 'Email of the person', uk: 'Пошта людини' },
  peopleInvite: { en: 'Invite', uk: 'Запросити' },
  peopleInviteSent: { en: 'The invitation email has been sent.', uk: 'Лист-запрошення надіслано.' },
  peopleInviteLinkHint: {
    en: 'The mail service is not connected, so send this link to the person yourself. It works once and expires in 7 days.',
    uk: 'Поштовий сервіс не підключено, тож надішліть це посилання людині самі. Воно одноразове і діє 7 днів.',
  },
  peopleInviteLink: { en: 'Invitation link', uk: 'Посилання-запрошення' },
  peopleInviteCopy: { en: 'Copy', uk: 'Скопіювати' },
  peopleInviteCopied: { en: 'Copied', uk: 'Скопійовано' },
  peopleInviteExists: { en: 'This person is already in the System.', uk: 'Ця людина вже є в Системі.' },
  peopleInviteMailFailed: {
    en: 'The email was not sent. Check the mail service settings. The reason:',
    uk: 'Лист не надіслано. Перевірте налаштування поштового сервісу. Причина:',
  },
  servicesTitle: { en: 'Third-party services', uk: 'Сторонні сервіси' },
  servicesMail: { en: 'Mail service', uk: 'Поштовий сервіс' },
  servicesMailHint: { en: 'Plain SMTP: the System sends its emails through it.', uk: 'Звичайний SMTP: через нього Система надсилає листи.' },
  servicesMailNotConnected: { en: 'Not connected', uk: 'Не підключено' },
  servicesMailConnected: { en: 'Connected', uk: 'Підключено' },
  mailHost: { en: 'Server address', uk: 'Адреса сервера' },
  mailPort: { en: 'Port', uk: 'Порт' },
  mailUser: { en: 'User name', uk: 'Ім’я користувача' },
  mailKey: { en: 'Key (password)', uk: 'Ключ (пароль)' },
  mailKeySaved: { en: 'A key is saved. Leave empty to keep it.', uk: 'Ключ збережено. Залиште порожнім, щоб не змінювати.' },
  mailFrom: { en: 'Sender address', uk: 'Адреса відправника' },
  mailServerCert: { en: 'Server certificate (PEM), optional', uk: 'Сертифікат сервера (PEM), необов’язково' },
  mailServerCertHint: {
    en: 'Only for a server with its own certificate. If set, the server is checked against it; if empty, against the usual certificate authorities.',
    uk: 'Лише для сервера з власним сертифікатом. Якщо задано, сервер перевіряється за ним; якщо порожньо — за звичайними центрами сертифікації.',
  },
  mailSave: { en: 'Save', uk: 'Зберегти' },
  mailSaved: { en: 'Saved', uk: 'Збережено' },
  mailBad: { en: 'Check the field:', uk: 'Перевірте поле:' },
  mailKeyRequired: { en: 'Enter the key for this user name.', uk: 'Введіть ключ для цього імені користувача.' },
  inviteTitle: { en: 'Invitation to the System', uk: 'Запрошення до Системи' },
  inviteFor: { en: 'Invitation for', uk: 'Запрошення для' },
  inviteSetPassword: { en: 'Set a password to sign in.', uk: 'Задайте пароль, щоб увійти.' },
  inviteSubmit: { en: 'Set password and sign in', uk: 'Задати пароль і увійти' },
  inviteExpired: {
    en: 'This invitation link no longer works: it was used, replaced by a newer one, or has expired. Ask the person who invited you for a new one.',
    uk: 'Це посилання-запрошення більше не діє: його використано, замінено новим або строк минув. Попросіть того, хто вас запросив, про нове.',
  },
  inviteToLogin: { en: 'Go to sign in', uk: 'На сторінку входу' },

  // Карточка 1.8: шаг кода из приложения и кнопки поставщиков на Э01
  loginOr: { en: 'or', uk: 'або' },
  loginWithGoogle: { en: 'Sign in with Google', uk: 'Увійти через Google' },
  loginWithMicrosoft: { en: 'Sign in with Microsoft', uk: 'Увійти через Microsoft' },
  providerError: {
    en: 'Could not sign in with this account. It must belong to a person invited to the System.',
    uk: 'Не вдалося увійти цим обліковим записом. Він має належати людині, запрошеній до Системи.',
  },
  codeTitle: { en: 'Code from the app', uk: 'Код із застосунку' },
  codeEnrollHint: {
    en: 'Add this key to your authenticator app, then enter the 6-digit code it shows.',
    uk: 'Додайте цей ключ у застосунок-автентифікатор і введіть 6-значний код, який він покаже.',
  },
  codeKey: { en: 'Key for the app', uk: 'Ключ для застосунку' },
  codeOpenApp: { en: 'Open in the app', uk: 'Відкрити в застосунку' },
  codeHint: { en: 'Enter the 6-digit code from your authenticator app.', uk: 'Введіть 6-значний код із застосунку-автентифікатора.' },
  codeLabel: { en: 'Code', uk: 'Код' },
  codeSubmit: { en: 'Sign in', uk: 'Увійти' },
  codeWrong: { en: 'Wrong code. Try again.', uk: 'Невірний код. Спробуйте ще раз.' },
  codeExpired: { en: 'Sign-in timed out. Enter your password again.', uk: 'Час входу минув. Введіть пароль ще раз.' },

  // Карточка 1.8: Э88 «Безопасность», вкладка «Вход»
  securityTabLogin: { en: 'Sign-in', uk: 'Вхід' },
  totpTitle: { en: 'Code from an authenticator app', uk: 'Код із застосунку-автентифікатора' },
  totpExplain: {
    en: 'When on, everyone, the Master included, enters a code from an authenticator app after the password. Each person sees their key at the next sign-in.',
    uk: 'Коли увімкнено, кожен, зокрема Майстер, після пароля вводить код із застосунку-автентифікатора. Свій ключ людина побачить під час наступного входу.',
  },
  totpOn: { en: 'On', uk: 'Увімкнено' },
  totpOff: { en: 'Off', uk: 'Вимкнено' },
  totpEnable: { en: 'Turn on code from the app', uk: 'Увімкнути код із застосунку' },
  totpDisable: { en: 'Turn off code from the app', uk: 'Вимкнути код із застосунку' },
  // Карточка 1.15: отзыв запасного кода Мастера (Т03.12)
  recoveryTitle: { en: 'Master recovery code', uk: 'Запасний код Майстра' },
  recoveryExplain: {
    en: 'Revoke the code if it may be known to someone else. The old code stops working at once; a new one is shown here once.',
    uk: 'Відкличте код, якщо він міг стати відомим комусь іншому. Старий код одразу перестає діяти; новий буде показано тут один раз.',
  },
  recoveryRevoke: { en: 'Revoke and issue a new code', uk: 'Відкликати й видати новий код' },
  recoveryRevoked: {
    en: 'The old code no longer works. New recovery code, shown only once: save it somewhere safe.',
    uk: 'Старий код більше не діє. Новий запасний код, показано лише один раз: збережіть його в надійному місці.',
  },
  settingsLoadError: { en: 'Could not load the settings. Reload the page.', uk: 'Не вдалося завантажити налаштування. Оновіть сторінку.' },

  // Карточка 1.8: Э84 «Сторонние сервисы», службы входа
  servicesLogin: { en: 'Sign-in services', uk: 'Служби входу' },
  service_google: { en: 'Google', uk: 'Google' },
  service_microsoft: { en: 'Microsoft', uk: 'Microsoft' },
  serviceOn: { en: 'Set up', uk: 'Налаштовано' },
  serviceOff: { en: 'Not set up', uk: 'Не налаштовано' },
  clientId: { en: 'Client ID', uk: 'Client ID' },
  clientSecret: { en: 'Client secret', uk: 'Client secret' },
  clientSecretKeep: { en: 'Leave empty to keep the saved secret.', uk: 'Залиште порожнім, щоб лишити збережений секрет.' },
  serviceRedirect: { en: 'Redirect address for the provider console', uk: 'Адреса повернення для консолі постачальника' },
  serviceEmptyHint: { en: 'An empty Client ID removes the button from the sign-in screen.', uk: 'Порожній Client ID прибирає кнопку з екрана входу.' },
  save: { en: 'Save', uk: 'Зберегти' },
  saving: { en: 'Saving…', uk: 'Збереження…' },
  saved: { en: 'Saved', uk: 'Збережено' },
  badClientId: { en: 'Client ID: Latin letters, digits and signs only, up to 512.', uk: 'Client ID: лише латинські літери, цифри та знаки, до 512.' },
  badSecret: { en: 'Enter the client secret.', uk: 'Введіть client secret.' },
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
