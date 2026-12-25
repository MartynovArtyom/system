// Извлечённый текст файла для модели (карточка 5.20, #331; Т16.54–Т16.60; стык с 5.21 — #331 7985174766, 7985283550).
// Права проверяет вызывающий: files.ts и memory.ts. Смещения и длина — в единицах строки JavaScript (UTF-16), как у read_file.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import type pg from 'pg';
import type { FileTextState } from './base.js';

const IV = 12;
const TAG = 16;

/** Ключ текста — свой, выведенный из ключа файла: байты файла зашифрованы тем же ключом с nonce по номеру куска. */
const textKey = (fileKey: Buffer): Buffer => Buffer.from(hkdfSync('sha256', fileKey, Buffer.alloc(0), 'system file text v1', 32));

export function sealText(text: string, fileKey: Buffer, id: string): Buffer {
  const iv = randomBytes(IV);
  const c = createCipheriv('aes-256-gcm', textKey(fileKey), iv);
  c.setAAD(Buffer.from(id, 'utf8'));
  return Buffer.concat([iv, c.update(text, 'utf8'), c.final(), c.getAuthTag()]);
}

export function openText(sealed: Buffer, fileKey: Buffer, id: string): string {
  if (sealed.length < IV + TAG) throw new Error('текст файла: шифротекст обрезан');
  const d = createDecipheriv('aes-256-gcm', textKey(fileKey), sealed.subarray(0, IV), { authTagLength: TAG });
  d.setAAD(Buffer.from(id, 'utf8'));
  d.setAuthTag(sealed.subarray(sealed.length - TAG));
  return Buffer.concat([d.update(sealed.subarray(IV, sealed.length - TAG)), d.final()]).toString('utf8');
}

/** Нынешний вид текста. Прежний модели не отдаётся: в таблицах съезжали столбцы. */
export const TEXT_VIEW = 2;

export const NO_TEXT_REASONS = ['old-format', 'unreadable', 'not-document'] as const;
/** Почему текста нет: старый .doc, .xls или .ppt; пароль, повреждён, одни картинки, вышел за пределы; не документ. */
export type NoTextReason = (typeof NO_TEXT_REASONS)[number];

export interface FileTextInfo {
  /** pending — ещё не разобран, разобран прежним видом или личное сейчас не открыть. */
  readonly state: FileTextState | 'pending';
  /** Только у none. */
  readonly why: NoTextReason | null;
  /** Excel или таблица OpenDocument. */
  readonly table: boolean;
  /** Длина текста; у pending и none — 0. */
  readonly chars: number;
}

/**
 * Строка x таблицы file_text устарела для файла f: разобрана прежним видом, а новый для неё другой. Офисные файлы лежат как
 * zip, старые документы — как octet-stream; у остальных поменялась только причина, почему текста нет.
 */
const STALE = `(x."view" < ${TEXT_VIEW} AND (f."mime" IN ('application/zip', 'application/octet-stream') OR x."state" = 'none'))`;

/** Файл f ждёт разбора. */
export const WAITS_FOR_TEXT = `NOT EXISTS (SELECT 1 FROM "file_text" x WHERE x."id" = f."id" AND NOT ${STALE})`;

export const PENDING_TEXT: FileTextInfo = { state: 'pending', why: null, table: false, chars: 0 };

/** Что известно о тексте этих файлов; кого нет в ответе — ждёт разбора. */
export async function textInfos(q: pg.Pool | pg.PoolClient, ids: readonly string[]): Promise<Map<string, FileTextInfo>> {
  if (ids.length === 0) return new Map();
  const r = await q.query<{ id: string; state: FileTextState; why: NoTextReason | null; isTable: boolean; chars: number }>(
    `SELECT x."id", x."state", x."why", x."isTable", x."chars" FROM "file_text" x JOIN "file" f ON f."id" = x."id" WHERE x."id" = ANY($1::uuid[]) AND NOT ${STALE}`,
    [ids],
  );
  return new Map(r.rows.map((x) => [x.id, { state: x.state, why: x.state === 'none' ? (x.why ?? 'unreadable') : null, table: x.isTable, chars: x.chars }]));
}

/** Весь текст; key — ключ личного файла. limit — неличный читается не дальше. Текста нет или он прежнего вида — null. */
export async function wholeText(q: pg.Pool | pg.PoolClient, id: string, key: Buffer | null, limit: number | null = null): Promise<string | null> {
  const r = await q.query<{ text: string | null; textSealed: Buffer | null }>(
    `SELECT CASE WHEN $2::integer IS NULL THEN x."text" ELSE left(x."text", $2::integer) END AS "text", x."textSealed" FROM "file_text" x JOIN "file" f ON f."id" = x."id" WHERE x."id" = $1 AND NOT ${STALE}`,
    [id, limit],
  );
  const x = r.rows[0];
  if (x === undefined) return null;
  return x.textSealed !== null ? (key === null ? null : openText(x.textSealed, key, id)) : x.text;
}

/**
 * Чтение кусками. База режет текст сама, если знаки в ней и в JavaScript считаются одинаково; есть эмодзи и подобные — или
 * файл личный, — текст читается целиком, один раз на читателя.
 */
export function textReader(pool: pg.Pool, id: string, key: Buffer | null): (offset: number, length: number) => Promise<string> {
  let whole: Promise<string | null> | null = null;
  let even: Promise<boolean> | null = null;
  return async (offset, length) => {
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 1) return '';
    even ??=
      key !== null
        ? Promise.resolve(false)
        : pool.query<{ even: boolean }>('SELECT char_length("text") = "chars" AS "even" FROM "file_text" WHERE "id" = $1', [id]).then((r) => r.rows[0]?.even === true);
    if (await even) {
      const r = await pool.query<{ part: string | null }>('SELECT substr("text", $2::integer, $3::integer) AS "part" FROM "file_text" WHERE "id" = $1', [
        id,
        Math.min(offset, 2_000_000_000) + 1,
        Math.min(length, 100_000_000),
      ]);
      return r.rows[0]?.part ?? '';
    }
    whole ??= wholeText(pool, id, key);
    return ((await whole) ?? '').slice(offset, offset + length);
  };
}
