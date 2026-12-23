// Типы вещей и подтипы документов (карточка 5.10; Т16.34, Т16.36, Т16.48; решения #272 7949186165 и 7949241062).
// Тип файла Система ставит сама по содержимому и имени, подтип — по слову в имени, затем в первой строке текста; без
// модели. Список подтипов — таблица: в коробке пять, Мастер добавляет и переименовывает, удаления нет.
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { FieldChange, Journal, JournalActor } from './journal.js';

type Q = pg.Pool | pg.PoolClient;

/** Типы, которые бывают у файла. */
export const FILE_TYPES = ['document', 'image', 'file'] as const;
export type FileType = (typeof FILE_TYPES)[number];
export const isFileType = (v: unknown): v is FileType => typeof v === 'string' && (FILE_TYPES as readonly string[]).includes(v);

/** Подтипы есть только у документа. */
export const SUBTYPED: FileType = 'document';

/** Пределы исполнителя (#272 7949538810), не строки ТЗ. */
export const SUBTYPE_LIMITS = { name: 60, count: 50 } as const;

export const SUBTYPE_LANGUAGES = ['en', 'uk'] as const;
export type SubtypeLanguage = (typeof SUBTYPE_LANGUAGES)[number];

export interface Subtype {
  /** Не меняется никогда: его хранит вещь. */
  readonly code: string;
  readonly names: Readonly<Record<SubtypeLanguage, string>>;
  readonly builtin: boolean;
}

export type SubtypeFailure =
  | { readonly ok: false; readonly error: 'forbidden' | 'not-found' | 'name-taken' | 'too-many' }
  | { readonly ok: false; readonly error: 'bad-name'; readonly field: SubtypeLanguage };
export type SubtypeResult = { readonly ok: true; readonly value: Subtype } | SubtypeFailure;

export interface ThingTypes {
  /** Подтипы документа: коробочные, затем добавленные. */
  subtypes(): Promise<Subtype[]>;
  /** Добавить подтип: только Мастер, нужны оба названия. */
  add(actor: JournalActor, names: Readonly<Record<string, unknown>>): Promise<SubtypeResult>;
  /** Переименовать: только Мастер, хотя бы одно название. */
  rename(actor: JournalActor, code: string, names: Readonly<Record<string, unknown>>): Promise<SubtypeResult>;
}

/** Документы, которые по первым байтам видны только как архив или неизвестные байты: их выдаёт расширение. */
const PACKED_DOCUMENT = /\.(?:docx|dotx|xlsx|xltx|pptx|ppsx|potx|odt|ods|odp|epub|docm|xlsm|pptm)$/i;
const OLD_DOCUMENT = /\.(?:doc|dot|xls|xlt|ppt|pps)$/i;

/** Тип файла по содержимому; имя помогает, только когда содержимое — архив или неизвестно. */
export function fileTypeOf(mime: string, name: string): FileType {
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('text/') || mime === 'application/pdf') return 'document';
  if (mime === 'application/zip' && PACKED_DOCUMENT.test(name)) return 'document';
  if (mime === 'application/octet-stream' && OLD_DOCUMENT.test(name)) return 'document';
  return 'file';
}

/** Нужно ли имя, чтобы узнать тип. */
export const typeNeedsName = (mime: string): boolean => mime === 'application/zip' || mime === 'application/octet-stream';

const forms = (stem: string, endings: string): string[] => endings.split(' ').map((e) => stem + (e === '-' ? '' : e));

/** Слова коробочных подтипов, EN и UK. Ключ — code: переименование подтипа распознавание не портит. */
const DICTIONARY: Readonly<Record<string, ReadonlySet<string>>> = {
  report: new Set(['report', 'reports', ...forms('звіт', '- у ом і ові и ів ам ами ах')]),
  regulation: new Set(['regulation', 'regulations', ...forms('регламент', '- у ом і ові и ів ам ами ах')]),
  procedure: new Set(['procedure', 'procedures', ...forms('процедур', '- а и і у ою ам ами ах')]),
  book: new Set(['book', 'books', 'книзі', ...forms('книг', '- а и у ою ам ами ах')]),
  article: new Set(['article', 'articles', 'статей', ...forms('статт', 'я і ю ею ям ями ях')]),
};

/** Слова текста: буквы и цифры порознь, без регистра; апостроф внутри слова убирается. */
function wordsOf(text: string): string[] {
  return text.normalize('NFC').toLowerCase().replace(/['’ʼ`]/g, '').match(/[\p{L}\p{M}]+|\p{N}+/gu) ?? [];
}

const contains = (words: readonly string[], phrase: readonly string[]): boolean =>
  phrase.length > 0 && words.some((_, i) => phrase.every((w, k) => words[i + k] === w));

function matches(list: readonly Subtype[], text: string): string[] {
  const words = wordsOf(text);
  return list
    .filter((s) => {
      const known = s.builtin ? DICTIONARY[s.code] : undefined;
      return known ? words.some((w) => known.has(w)) : SUBTYPE_LANGUAGES.some((l) => contains(words, wordsOf(s.names[l])));
    })
    .map((s) => s.code);
}

/** Первая непустая строка текста. */
export const firstLine = (text: string): string => (/\S[^\r\n]*/.exec(text)?.[0] ?? '').slice(0, 300);

/**
 * Подтип документа: по имени файла, а если в имени нет ни одного — по первой строке текста. Ставится, только когда подошёл
 * ровно один; ни одного или два — null, не распознан.
 */
export function recognizeSubtype(list: readonly Subtype[], fileName: string, text: string | null = null): string | null {
  const byName = matches(list, fileName.replace(/\.[^.\s]{1,10}$/, ''));
  if (byName.length > 0) return byName.length === 1 ? (byName[0] as string) : null;
  const byText = text === null ? [] : matches(list, firstLine(text));
  return byText.length === 1 ? (byText[0] as string) : null;
}

export async function loadSubtypes(q: Q): Promise<Subtype[]> {
  const r = await q.query<{ code: string; nameEn: string; nameUk: string; builtin: boolean }>(
    'SELECT "code", "nameEn", "nameUk", "builtin" FROM "thing_subtype" ORDER BY "position"',
  );
  return r.rows.map((x) => ({ code: x.code, names: { en: x.nameEn, uk: x.nameUk }, builtin: x.builtin }));
}

/**
 * Подтип личного файла — для его автора, при показе (карточка 5.10): в базе его нет, иначе подтип рассказал бы
 * о содержимом. opened — вещи, чьи имена раскрыты.
 */
export async function withPersonalSubtypes<T extends { readonly id: string; readonly title: string; readonly type: string; readonly subtype: string | null }>(q: Q, rows: T[], opened: ReadonlySet<string>): Promise<T[]> {
  const wants = (r: T): boolean => opened.has(r.id) && r.type === SUBTYPED && r.subtype === null;
  if (!rows.some(wants)) return rows;
  const list = await loadSubtypes(q);
  return rows.map((r) => (wants(r) ? { ...r, subtype: recognizeSubtype(list, r.title) } : r));
}

/** Тип и подтип нового неличного файла. */
export async function typeOfFile(q: Q, mime: string, name: string, text: string | null = null): Promise<{ type: FileType; subtype: string | null }> {
  const type = fileTypeOf(mime, name);
  return { type, subtype: type === SUBTYPED ? recognizeSubtype(await loadSubtypes(q), name, text) : null };
}

/** Управляющие знаки и знаки направления письма. */
const BAD_NAME = /[\p{Cc}\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

function cleanName(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.normalize('NFC').trim();
  return t !== '' && t.length <= SUBTYPE_LIMITS.name && !BAD_NAME.test(t) ? t : null;
}

const LOCK_KEY = 1_797_360_001;

export function createThingTypes(pool: pg.Pool, journal: Journal): ThingTypes {
  /** Правка списка: право, замок (иначе две правки разом дали бы одно название дважды) и журнал до COMMIT. */
  async function edit(actor: JournalActor, work: (client: pg.PoolClient, list: readonly Subtype[]) => Promise<SubtypeResult>): Promise<SubtypeResult> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const master = await client.query('SELECT 1 FROM "installation" WHERE "masterUserId"::text = $1', [actor.id]);
      let result: SubtypeResult = { ok: false, error: 'forbidden' };
      if (master.rowCount === 1) {
        await client.query('SELECT pg_advisory_xact_lock($1)', [LOCK_KEY]);
        result = await work(client, await loadSubtypes(client));
      }
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  const taken = (list: readonly Subtype[], names: Partial<Record<SubtypeLanguage, string>>, except?: string): boolean =>
    list.some((s) => s.code !== except && SUBTYPE_LANGUAGES.some((l) => names[l]?.toLowerCase() === s.names[l].toLowerCase()));

  const record = (action: 'subtype.created' | 'subtype.changed', actor: JournalActor, code: string, change: Record<string, FieldChange>): Promise<unknown> =>
    journal.record({ action, person: { id: actor.id, label: actor.email }, object: { type: 'subtype', id: code }, change });

  return {
    subtypes: () => loadSubtypes(pool),

    add: (actor, input) =>
      edit(actor, async (client, list) => {
        const en = cleanName(input['en']);
        if (en === null) return { ok: false, error: 'bad-name', field: 'en' };
        const uk = cleanName(input['uk']);
        if (uk === null) return { ok: false, error: 'bad-name', field: 'uk' };
        if (taken(list, { en, uk })) return { ok: false, error: 'name-taken' };
        if (list.length >= SUBTYPE_LIMITS.count) return { ok: false, error: 'too-many' };
        const code = randomUUID();
        await client.query('INSERT INTO "thing_subtype" ("code", "type", "nameEn", "nameUk") VALUES ($1, $2, $3, $4)', [code, SUBTYPED, en, uk]);
        await record('subtype.created', actor, code, { en: { after: en }, uk: { after: uk } });
        return { ok: true, value: { code, names: { en, uk }, builtin: false } };
      }),

    rename: (actor, code, input) =>
      edit(actor, async (client, list) => {
        const was = list.find((s) => s.code === code);
        if (was === undefined) return { ok: false, error: 'not-found' };
        const names: Record<SubtypeLanguage, string> = { ...was.names };
        const change: Record<string, FieldChange> = {};
        for (const l of SUBTYPE_LANGUAGES) {
          if (input[l] === undefined) continue;
          const name = cleanName(input[l]);
          if (name === null) return { ok: false, error: 'bad-name', field: l };
          names[l] = name;
          if (name !== was.names[l]) change[l] = { before: was.names[l], after: name };
        }
        if (input['en'] === undefined && input['uk'] === undefined) return { ok: false, error: 'bad-name', field: 'en' };
        if (Object.keys(change).length === 0) return { ok: true, value: was };
        if (taken(list, names, code)) return { ok: false, error: 'name-taken' };
        await client.query('UPDATE "thing_subtype" SET "nameEn" = $2, "nameUk" = $3 WHERE "code" = $1', [code, names.en, names.uk]);
        await record('subtype.changed', actor, code, change);
        return { ok: true, value: { ...was, names } };
      }),
  };
}
