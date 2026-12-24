// База знаний без экрана (карточка 5.12): отбор в адресе и в запросе, куда ведёт найденное, чем читать файл, отказы.
import { ApiError, type BaseItem, type BaseThing, type Subtype } from './api';
import { isKey, t, type Key, type Lang } from './i18n';
import { thingAddress, thingPath, uploadFail, type AttachError } from './thing-model';

export const KNOWLEDGE_PATH = '/home/knowledge';
export const READER_PATH = `${KNOWLEDGE_PATH}/read`;
export const readerPath = (id: string, section?: string): string =>
  `${READER_PATH}/${encodeURIComponent(id)}${section === undefined ? '' : `?section=${encodeURIComponent(section)}`}`;

/** «Поиск» нажат в коридоре или в нижней полосе: поле на странице базы берёт курсор. С плитки курсор не ставится: на телефоне он открыл бы клавиатуру. */
let focusWanted = false;
export const focusSearch = (): void => {
  focusWanted = true;
};
export const takeFocus = (): boolean => {
  const wanted = focusWanted;
  focusWanted = false;
  return wanted;
};

/** Что лежит в списке без слов: свои чаты и агенты живут в «Компе» (решение 4, #279). */
const LISTED: readonly string[] = ['document', 'image', 'file', 'record'];
export const TYPE_OPTIONS: readonly string[] = [...LISTED, 'chat', 'agent', 'message'];
export const SUBTYPED = 'document';

export interface BaseFilter {
  q: string;
  type: string;
  subtype: string;
  category: string;
  /** '', me или id человека. */
  author: string;
  /** Дни ГГГГ-ММ-ДД по часам человека, оба включительно. */
  from: string;
  to: string;
}
export const NO_FILTER: BaseFilter = { q: '', type: '', subtype: '', category: '', author: '', from: '', to: '' };
const FIELDS = Object.keys(NO_FILTER) as (keyof BaseFilter)[];

export function filterFromUrl(search: string): BaseFilter {
  const params = new URLSearchParams(search);
  const f = { ...NO_FILTER };
  for (const k of FIELDS) f[k] = params.get(k) ?? '';
  return f.type === SUBTYPED ? f : { ...f, subtype: '' };
}
export function filterToUrl(f: BaseFilter): string {
  const params = new URLSearchParams();
  for (const k of FIELDS) if (f[k] !== '') params.set(k, f[k]);
  const qs = params.toString();
  return qs === '' ? KNOWLEDGE_PATH : `${KNOWLEDGE_PATH}?${qs}`;
}
export const isFiltered = (f: BaseFilter): boolean => FIELDS.some((k) => f[k] !== '');

/** Полночь дня по часам человека; сервер день без времени считает по UTC. */
function midnight(day: string, plusDays: number): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + plusDays);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function baseQuery(f: BaseFilter, cursor: string | null): URLSearchParams {
  const params = new URLSearchParams();
  if (f.q !== '') params.set('q', f.q);
  if (f.type !== '') params.set('type', f.type);
  else if (f.q === '') for (const x of LISTED) params.append('type', x);
  if (f.subtype !== '') params.set('subtype', f.subtype);
  if (f.category !== '') params.set('category', f.category);
  if (f.author !== '') params.set('author', f.author);
  const from = midnight(f.from, 0);
  const to = midnight(f.to, 1);
  if (from !== null) params.set('from', from);
  if (to !== null) params.set('to', to);
  if (cursor !== null) params.set('cursor', cursor);
  return params;
}

export const isMessage = (item: BaseItem): item is Extract<BaseItem, { kind: 'message' }> => 'messageId' in item;
export const itemKey = (item: BaseItem): string => (isMessage(item) ? `m-${item.messageId}` : item.id);
/** Страницы склеиваются без повторов: между ними список на сервере мог сдвинуться. */
export function joined(before: readonly BaseItem[], more: readonly BaseItem[]): BaseItem[] {
  const have = new Set(before.map(itemKey));
  return [...before, ...more.filter((x) => !have.has(itemKey(x)))];
}

/** Куда ведёт строка. Закрытая — всегда на страницу вещи: там «Попросить доступ» (Э64). */
export function itemAddress(item: BaseItem): string {
  if (isMessage(item)) return `${thingAddress({ id: item.chatId, kind: 'chat' })}?message=${encodeURIComponent(item.messageId)}`;
  return item.access ? thingAddress(item) : thingPath(item.id);
}

export function typeText(type: string, subtype: string | null, subtypes: readonly Subtype[], lang: Lang): string {
  const key = `baseType_${type}`;
  const name = isKey(key) ? t(lang, key) : t(lang, 'thingTitle');
  const sub = subtypes.find((s) => s.code === subtype)?.names[lang];
  return sub === undefined ? name : `${name}: ${sub}`;
}

// ---- Читалка ----

/** Чем показать файл: сам файл во встроенном просмотрщике, картинка, текст с разметкой, текст как есть. */
export type ReaderView = 'pdf' | 'image' | 'markdown' | 'text';
const IMAGES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
export function readerView(file: { mime: string; name: string }, wide: boolean): ReaderView {
  if (file.mime === 'application/pdf' && wide) return 'pdf';
  if (IMAGES.includes(file.mime)) return 'image';
  return file.mime === 'text/markdown' || /\.(md|markdown)$/i.test(file.name) ? 'markdown' : 'text';
}
/** У текстовых файлов терять нечего; у остальных извлечённый текст показан без оформления, и об этом сказано. */
export const isPlain = (mime: string): boolean => mime.startsWith('text/') || mime === 'application/json';
/** Есть ли что читать: документ или картинка. */
export const isReadable = (item: Pick<BaseThing, 'file' | 'type'>): boolean => item.file !== null && (item.type === SUBTYPED || IMAGES.includes(item.file.mime));

/** Разделы Т04.04 — подтипы коробки по коду; остальные документы — в «Других» (решение 5, #279). */
export const SECTIONS = ['regulation', 'procedure', 'book', 'article'] as const;
export const OTHER = 'other';
export const sectionOf = (subtype: string | null): string => SECTIONS.find((s) => s === subtype) ?? OTHER;
/** Имена подтипов из коробки: пока Мастер их не менял, раздел назван во множественном числе, как в Т04.04. */
const BOX_NAMES: Readonly<Partial<{ [code: string]: { en: string; uk: string } }>> = {
  regulation: { en: 'Regulation', uk: 'Регламент' },
  procedure: { en: 'Procedure', uk: 'Процедура' },
  book: { en: 'Book', uk: 'Книга' },
  article: { en: 'Article', uk: 'Стаття' },
};
export function sectionName(code: (typeof SECTIONS)[number] | typeof OTHER, subtypes: readonly Subtype[], lang: Lang): string {
  const name = subtypes.find((s) => s.code === code)?.names[lang];
  return name === undefined || name === BOX_NAMES[code]?.[lang] ? t(lang, `readerSection_${code}`) : name;
}
export const isSection = (code: string | null): code is string => code === OTHER || SECTIONS.some((s) => s === code);

// ---- Отказы ----

export const BASE_ERRORS = ['bad-request', 'bad-category', 'too-many', 'busy', 'unavailable', 'failed'] as const;
export type BaseErrorCode = (typeof BASE_ERRORS)[number];
export function baseFail(err: unknown): BaseErrorCode {
  return err instanceof ApiError ? (BASE_ERRORS.find((c) => c === err.code) ?? 'failed') : 'failed';
}

export const UPLOAD_ERRORS = ['no-file', 'upload-forbidden', 'bad-category', 'failed'] as const;
export type UploadError = (typeof UPLOAD_ERRORS)[number] | AttachError;
/** Свой текст — у пределов и у выбора человека; пойманный файл и сбой — одно «не загрузился» (Т17.24). */
export const baseUploadFail = (err: unknown): UploadError =>
  err instanceof ApiError && (err.code === 'upload-forbidden' || err.code === 'bad-category') ? err.code : uploadFail(err);
export const uploadErrorKey = (code: UploadError): Key => (UPLOAD_ERRORS.some((c) => c === code) ? (`baseUploadError_${code}` as Key) : (`attachError_${code}` as Key));
