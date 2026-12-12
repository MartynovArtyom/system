/**
 * Строки экранов входа (карточка 1.3: Э01, Э03, Э04). Языки EN и UK (решение Артёма 08.12); русского в интерфейсе нет.
 * Все строки только отсюда, чтобы язык и оформление (карточка 1.6) ничего не переписывали.
 */
export const LANGS = ['en', 'uk'] as const;
export type Lang = (typeof LANGS)[number];

/** Ключ выбранного языка в браузере — тот же, что у каркаса интерфейса 1.5. */
export const LANG_KEY = 'system-lang';

const dict = {
  appName: { en: 'System', uk: 'Система' },
  language: { en: 'Language', uk: 'Мова' },
  loading: { en: 'Loading…', uk: 'Завантаження…' },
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
} as const satisfies Record<string, Record<Lang, string>>;

export type Key = keyof typeof dict;

export function t(lang: Lang, key: Key): string {
  return dict[key][lang];
}

export function isLang(value: unknown): value is Lang {
  return value === 'en' || value === 'uk';
}

/** Все ключи — для проверки, что у каждого есть оба языка. */
export const KEYS = Object.keys(dict) as Key[];
export function entry(key: Key): Record<Lang, string> {
  return dict[key];
}
