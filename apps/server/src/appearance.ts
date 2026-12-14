import type { AppearanceRepository, Database, JournalActor } from '@system/db';
import { sanitizeSvg } from './svg.js';

/**
 * Язык и оформление установки и язык человека (карточка 1.6; Т04.19, Т04.21–Т04.23; экран Э89).
 * Хранилища — интерфейсы: на сервере база через шов @system/db (db*Store ниже), в модульных тестах — память.
 */
export const LANGUAGES = ['en', 'uk'] as const;
export type Language = (typeof LANGUAGES)[number];

export function isLanguage(value: unknown): value is Language {
  return value === 'en' || value === 'uk';
}

/** Язык встречи до выбора Мастера: английский (решение тимлида в #40). */
export const DEFAULT_LANGUAGE: Language = 'en';

export interface Logo {
  type: 'image/png' | 'image/svg+xml';
  bytes: Buffer;
  /** Меняется при каждой загрузке: адрес логотипа с ним не застревает в кеше браузера. */
  version: string;
}

export interface Appearance {
  language: Language;
  /** Основной цвет бренда, #rrggbb строчными; без него — цвета по умолчанию. */
  primary: string | null;
  logo: Logo | null;
}

export interface AppearanceStore {
  get(): Promise<Appearance>;
  /** Сохранить; кто сохранил — в журнал (карточка 2.2). */
  set(next: Appearance, by: JournalActor): Promise<void>;
}

export interface UserLanguageStore {
  get(userId: string): Promise<Language | undefined>;
  set(userId: string, language: Language): Promise<void>;
  /** Выбор на входе (Т04.32): записать, только если своего языка ещё нет; вернуть действующий язык. */
  setIfAbsent(userId: string, language: Language): Promise<Language>;
}

export function memoryAppearanceStore(): AppearanceStore {
  let value: Appearance = { language: DEFAULT_LANGUAGE, primary: null, logo: null };
  return {
    get: async () => value,
    set: async (next) => {
      value = next;
    },
  };
}

export function memoryUserLanguageStore(): UserLanguageStore {
  const data = new Map<string, Language>();
  return {
    get: async (id) => data.get(id),
    set: async (id, language) => {
      data.set(id, language);
    },
    setIfAbsent: async (id, language) => {
      const saved = data.get(id);
      if (saved !== undefined) return saved;
      data.set(id, language);
      return language;
    },
  };
}

/** Язык человека: свой выбор, а пока его нет — язык встречи установки (Т04.22). */
export async function languageFor(users: UserLanguageStore, appearance: AppearanceStore, userId: string): Promise<Language> {
  return (await users.get(userId)) ?? (await appearance.get()).language;
}

export const MAX_LOGO_BYTES = 512 * 1024;
const COLOR = /^#[0-9a-f]{6}$/i;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export type BrandInput = { primary?: unknown; logo?: unknown };
export type BrandResult = { ok: true; primary: string | null; logo: Logo | null } | { ok: false; error: string };

/**
 * Проверяет присланное оформление. Логотип: PNG или SVG, не больше 512 КБ (после base64);
 * SVG перед сохранением очищается (svg.ts), PNG проверяется по сигнатуре.
 */
export function parseBrand(input: BrandInput, current: Appearance, version: string): BrandResult {
  let primary = current.primary;
  if (input.primary !== undefined) {
    if (input.primary === null) primary = null;
    else if (typeof input.primary === 'string' && COLOR.test(input.primary)) primary = input.primary.toLowerCase();
    else return { ok: false, error: 'bad-color' };
  }
  let logo = current.logo;
  if (input.logo !== undefined) {
    if (input.logo === null) {
      logo = null;
    } else {
      const raw = input.logo as { type?: unknown; data?: unknown };
      if (typeof raw.data !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(raw.data)) return { ok: false, error: 'bad-logo' };
      const bytes = Buffer.from(raw.data, 'base64');
      if (bytes.length === 0) return { ok: false, error: 'bad-logo' };
      if (bytes.length > MAX_LOGO_BYTES) return { ok: false, error: 'logo-too-large' };
      if (raw.type === 'image/png') {
        if (!bytes.subarray(0, 8).equals(PNG_MAGIC)) return { ok: false, error: 'bad-logo' };
        logo = { type: 'image/png', bytes, version };
      } else if (raw.type === 'image/svg+xml') {
        const clean = sanitizeSvg(bytes.toString('utf8'));
        if (clean === null) return { ok: false, error: 'bad-logo' };
        logo = { type: 'image/svg+xml', bytes: Buffer.from(clean, 'utf8'), version };
      } else {
        return { ok: false, error: 'logo-type' };
      }
    }
  }
  return { ok: true, primary, logo };
}

/** Язык человека в базе. Что пришло из базы, ещё раз проверяется. */
export function dbUserLanguageStore(db: Pick<Database, 'userLanguage'>): UserLanguageStore {
  return {
    get: async (id) => {
      const v = await db.userLanguage.get(id);
      return isLanguage(v) ? v : undefined;
    },
    set: (id, language) => db.userLanguage.set(id, language),
    setIfAbsent: async (id, language) => {
      const v = await db.userLanguage.setIfAbsent(id, language);
      // Сохранённое раньше значение вне списка языков (не должно быть: база держит ограничение) — действует выбор со входа.
      return isLanguage(v) ? v : language;
    },
  };
}

/** Язык встречи и оформление в базе; пока Мастер ничего не сохранял — значения по умолчанию. Изменения пишутся в журнал. */
export function dbAppearanceStore(repo: AppearanceRepository): AppearanceStore {
  return {
    get: async () => {
      const v = await repo.get();
      if (!v) return { language: DEFAULT_LANGUAGE, primary: null, logo: null };
      const t = v.logo?.type;
      const logo: Logo | null =
        v.logo && (t === 'image/png' || t === 'image/svg+xml') ? { type: t, bytes: v.logo.bytes, version: v.logo.version } : null;
      return { language: isLanguage(v.language) ? v.language : DEFAULT_LANGUAGE, primary: v.primary, logo };
    },
    set: (next, by) => repo.set(next, by),
  };
}
