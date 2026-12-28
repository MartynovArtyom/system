// База знаний: список, отбор, поиск по словам, карточка и текст файлов (карточка 5.6; Т04.03, Т04.05, Т11.16, Т11.23,
// Т16.03, Т16.09, Т16.15, Т16.35, Т16.37, Т16.38, Н.12; договор #268 7947819782, решение 7947833253).
// Кто что видит, решает правило things.ts (opens, titleVisible): своего здесь нет. Закрытая вещь находится только по
// названию (Т11.23) и только без отбора по автору, дате и категории: само попадание в отбор раскрыло бы это поле.
// Сообщения чатов ищет chat-search.ts (карточка 5.11), здесь они встают в общую выдачу.
// Личное по происхождению находит только автор: его имена и тексты расшифровываются и сравниваются в памяти.
import { setImmediate as breathe } from 'node:timers/promises';
import type pg from 'pg';
import { loadAccess, loadTree, type CategoryTree } from './access.js';
import { messagePlace, messageSpots, scanMessages, searchableChats, type MessageHit, type MessagePlace, type MessageSpot } from './chat-search.js';
import { openText, sealText, TEXT_VIEW, WAITS_FOR_TEXT, type NoTextReason } from './file-text.js';
import type { FileSource } from './files.js';
import { FILE_TYPES, SUBTYPED, loadSubtypes, recognizeSubtype, withPersonalSubtypes } from './types.js';
import { isUuid, likePattern } from './journal.js';
import { KeysUnavailableError, openSealedNames, vaultShut, type PersonalKeys } from './personal-key.js';
import { QUERY_LIMITS, queryWords, searchWords, snippetAt, textMatcher, type QueryWord } from './search-words.js';
import { isThingKind, opens, sealedName, sharedPersonal, titleVisible, type ThingKind, type ThingVisibility } from './things.js';

/** Пределы (выбор разработчика, приняты в #268 7947833253; не строки ТЗ). */
export const BASE_LIMITS = {
  page: 50,
  pageMax: 100,
  /** Сколько ждём базу на один запрос, мс. */
  queryMs: 5000,
  /** Знаков извлечённого текста у одного файла. */
  fileChars: 1_000_000,
  /** Знаков извлечённого текста во всей установке: он лежит в базе и входит в каждый её дамп. */
  totalChars: 300_000_000,
  /** Своих личных вещей и знаков их текста на один запрос, новые первыми. */
  personalThings: 1000,
  personalChars: 20_000_000,
} as const;

export const FILE_TEXT_STATES = ['ready', 'truncated', 'none'] as const;
export type FileTextState = (typeof FILE_TEXT_STATES)[number];

export interface BaseQuery {
  readonly q?: string;
  readonly types?: readonly string[];
  readonly subtypes?: readonly string[];
  readonly category?: string;
  /** id автора или me. */
  readonly author?: string;
  /** Создана не раньше from и раньше to. */
  readonly from?: Date;
  readonly to?: Date;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface BaseItem {
  readonly access: true;
  readonly id: string;
  readonly kind: ThingKind;
  readonly type: string;
  readonly subtype: string | null;
  /** null — название личного сейчас не раскрыть (хранилище заперто) или у личного чата его нет. */
  readonly title: string | null;
  readonly author: { readonly id: string; readonly email: string };
  readonly createdAt: Date;
  readonly categoryIds: string[];
  readonly visibility: ThingVisibility;
  readonly file: { readonly mime: string; readonly sizeBytes: number; readonly source: FileSource } | null;
  /** Где нашлись слова; без слов — null. */
  readonly match: 'title' | 'text' | null;
  readonly snippet: string | null;
  /** Чат в архиве (6.118). */
  readonly archived?: true;
}

/** Закрытая вещь: только название (Т11.23). */
export interface BaseClosedItem {
  readonly access: false;
  readonly id: string;
  readonly kind: ThingKind;
  readonly type: string;
  readonly subtype: string | null;
  readonly title: string;
}

/** Вид найденного сообщения в отборе по type: вещью сообщение не бывает. */
export const MESSAGE_TYPE = 'message';

/** Сообщение своего чата, найденное по тексту (5.11). */
export interface BaseMessageItem {
  readonly access: true;
  readonly kind: typeof MESSAGE_TYPE;
  readonly chatId: string;
  readonly messageId: string;
  /** Название чата; null — его нет или его сейчас не раскрыть. */
  readonly title: string | null;
  readonly role: 'person' | 'agent';
  readonly createdAt: Date;
  readonly match: 'text';
  readonly snippet: string;
  /** Чат в архиве (6.118). */
  readonly archived?: true;
}

export interface BaseCard extends Omit<BaseItem, 'match' | 'snippet' | 'archived'> {
  /** Чат рождения файла; null — его нет или смотрящий его не открывает. */
  readonly chatId: string | null;
  /** Ищется ли файл по содержимому; pending — ещё не разобран; null — это не файл. */
  readonly text: FileTextState | 'pending' | null;
}

/**
 * ok — личное просмотрено; locked — хранилище ключей заперто; partial — просмотрено не всё (пределы). Сообщения после
 * предела — на следующих страницах: next есть и у неполной, даже пустой страницы.
 */
export type PersonalScan = 'ok' | 'locked' | 'partial';

export interface BasePage {
  readonly items: (BaseItem | BaseClosedItem | BaseMessageItem)[];
  readonly next: string | null;
  readonly personal: PersonalScan;
}

export type BaseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: 'bad-category' | 'busy' | 'not-found' | 'forbidden' }
  | { readonly ok: false; readonly error: 'bad-request'; readonly field: string };

/** Файл, из которого пора извлечь текст. */
export interface TextSource {
  readonly id: string;
  readonly mime: string;
  readonly sizeBytes: number;
  /** Ключ байтов личного файла; null — байты лежат как есть. */
  readonly key: Buffer | null;
  /** Текст запишется шифротекстом: файл личный. false при ключе — файл назван рабочим (5.15). */
  readonly sealed: boolean;
}

export interface Base {
  search(viewerId: string, query: BaseQuery): Promise<BaseResult<BasePage>>;
  /** Не видит — not-found, видит только названием — forbidden: как у вещей. */
  card(viewerId: string, id: string): Promise<BaseResult<BaseCard>>;
  /** Есть ли неразобранные файлы (для задания очереди). */
  hasPendingText(): Promise<boolean>;
  /**
   * Следующий файл без текста, id после after. sealed: false — личные не нужны. Личный при запертом хранилище —
   * locked: он ждёт отпирания.
   * Пишет сама Система, от её имени; содержимого отсюда человек не получает.
   */
  nextPendingText(after: string | null, sealed: boolean): Promise<{ readonly id: string; readonly source: TextSource | 'locked' } | null>;
  /** Записать извлечённое (null — текста нет). Сверх пределов — начало текста или none. */
  saveText(id: string, text: string | null, truncated: boolean, key: Buffer | null, about?: { readonly why?: NoTextReason; readonly table?: boolean }): Promise<FileTextState>;
  /**
   * Один файл для разбора вне очереди (5.20). waiting — ещё на проверке или личное заперто: спросить позже; done — разбирать
   * нечего.
   */
  pendingText(id: string): Promise<TextSource | 'waiting' | 'done'>;
}

const MICROS = (t: string): string => `(extract(epoch FROM ${t}."createdAt") * 1000000)::bigint`;

interface Row {
  id: string;
  kind: ThingKind;
  title: string;
  authorId: string;
  email: string;
  type: string;
  subtype: string | null;
  visibility: ThingVisibility;
  createdAt: Date;
  /** createdAt в микросекундах: порядок и страницы — по нему, Date хранит только миллисекунды. */
  at: string;
  categoryIds: string[];
  mime: string | null;
  sizeBytes: string | null;
  source: FileSource | null;
  open: boolean;
  /** Название шифротекстом: личный файл или личный чат. */
  sealed: Buffer | null;
  /** Личное: название в базе открыто не лежит, в title — код вида. */
  hidden: boolean;
  rank: number;
}

/** Название этой вещи в базе не лежит открыто. */
const HIDDEN_TITLE = `(t."personalOrigin" AND NOT t."titleOpen" AND (f."nameSealed" IS NOT NULL OR coalesce(ch."personal", false)))`;
const COLUMNS = `t."id", t."kind", t."title", t."authorId", au."email", t."type", t."subtype", t."visibility", t."createdAt",
  ${MICROS('t')}::text AS "at",
  ARRAY(SELECT tc."categoryId"::text FROM "thing_category" tc WHERE tc."thingId" = t."id" ORDER BY tc."categoryId") AS "categoryIds",
  f."mime", f."sizeBytes"::text AS "sizeBytes", f."source",
  coalesce(${sealedName('t', 'f')}, ch."titleSealed") AS "sealed",
  ${HIDDEN_TITLE} AS "hidden"`;
const JOINS = `JOIN "user" au ON au."id" = t."authorId" LEFT JOIN "file" f ON f."id" = t."id" LEFT JOIN "chat" ch ON ch."id" = t."id"`;

/** Условия с их параметрами в новую нумерацию: $1 и $2 (смотрящий, Мастер ли) остаются. */
function rebind(clauses: readonly string[], params: readonly unknown[]): { clauses: string[]; params: unknown[] } {
  const out = params.slice(0, 2);
  const again = clauses.map((w) => w.replace(/\$(\d+)/g, (_, n: string) => (Number(n) <= 2 ? `$${n}` : `$${out.push(params[Number(n) - 1])}`)));
  return { clauses: again, params: out };
}

const isTimeout = (err: unknown): boolean => (err as { code?: unknown } | null)?.code === '57014';

export function createBase(pool: pg.Pool, keys?: PersonalKeys): Base {
  /** Чтение одним снимком и со сроком: тяжёлый запрос не держит базу. */
  async function reading<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await client.query(`SET LOCAL statement_timeout = ${BASE_LIMITS.queryMs}`);
      const out = await work(client);
      await client.query('COMMIT');
      return out;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  const item = (r: Row, title: string | null, tree: CategoryTree): Omit<BaseItem, 'match' | 'snippet' | 'archived'> => ({
    access: true,
    id: r.id,
    kind: r.kind,
    type: r.type,
    subtype: r.subtype,
    title,
    author: { id: r.authorId, email: r.email },
    createdAt: r.createdAt,
    categoryIds: r.categoryIds.filter((id) => tree.visible(id)),
    visibility: r.visibility,
    file: r.mime !== null && r.sizeBytes !== null && r.source !== null ? { mime: r.mime, sizeBytes: Number(r.sizeBytes), source: r.source } : null,
  });

  /** Подтип личного файла в базе не хранится: автор видит его по имени (5.10). */
  async function shown(r: Row, title: string | null, tree: CategoryTree): Promise<Omit<BaseItem, 'match' | 'snippet' | 'archived'>> {
    const plain = item(r, title, tree);
    if (r.kind !== 'file' || r.sealed === null || title === null) return plain;
    return (await withPersonalSubtypes(pool, [{ ...plain, title }], new Set([r.id])))[0] ?? plain;
  }

  /** Личные названия одним обращением к хранилищу; заперто — null. Открывает их только автор, ключ — смотрящего. */
  async function titles(viewerId: string, rows: readonly Row[]): Promise<Map<string, string> | null> {
    const list = rows.filter((r) => r.sealed !== null && r.authorId === viewerId);
    if (list.length === 0) return new Map();
    try {
      if (!keys) throw new KeysUnavailableError('не подключено');
      const plain = await keys.decryptPersonalMany(viewerId, list.map((r) => new Uint8Array(r.sealed as Buffer)));
      return new Map(list.map((r, i) => [r.id, String(JSON.parse(Buffer.from(plain[i] as Uint8Array).toString('utf8')))]));
    } catch (err) {
      if (!vaultShut(err)) throw err;
      return null;
    }
  }

  /** Названия чатов найденных сообщений: право на чат уже проверено. */
  async function titlesOfChats(viewerId: string, ids: readonly string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const r = await pool.query<{ id: string; title: string; personal: boolean; sealed: Buffer | null }>(
      `SELECT t."id", t."title", t."personalOrigin" AS "personal", CASE WHEN t."personalOrigin" THEN c."titleSealed" END AS "sealed" FROM "chat" c JOIN "thing" t ON t."id" = c."id" WHERE c."id" = ANY($1::uuid[])`,
      [[...new Set(ids)]],
    );
    const out = new Map<string, string>(r.rows.flatMap((x) => (x.personal ? [] : [[x.id, x.title] as const])));
    try {
      const sealed = r.rows.flatMap((x) => (x.sealed !== null ? [{ id: x.id, sealed: x.sealed }] : []));
      for (const [id, title] of await openSealedNames(keys, viewerId, sealed)) out.set(id, title);
    } catch (err) {
      if (!vaultShut(err)) throw err;
    }
    return out;
  }

  /** Какие из найденных чатов в архиве (6.118): право на них уже проверено. */
  async function archivedChats(ids: readonly string[]): Promise<ReadonlySet<string>> {
    if (ids.length === 0) return new Set();
    const r = await pool.query<{ id: string }>('SELECT "id" FROM "chat" WHERE "id" = ANY($1::uuid[]) AND "archivedAt" IS NOT NULL', [[...new Set(ids)]]);
    return new Set(r.rows.map((x) => x.id));
  }

  /** Основы английских слов запроса из словаря PostgreSQL; служебное слово — пустая строка. */
  async function stemsOf(q: pg.PoolClient, words: readonly QueryWord[]): Promise<Map<string, string>> {
    const english = words.filter((w) => w.rule === 'english').map((w) => w.word);
    if (english.length === 0) return new Map();
    const r = await q.query<{ word: string; stem: string }>(
      `SELECT w AS "word", coalesce((ts_lexize('english_stem', w))[1], '') AS "stem" FROM unnest($1::text[]) w`,
      [english],
    );
    return new Map(r.rows.map((x) => [x.word, x.stem]));
  }

  /**
   * Просмотр личного в памяти: имена до 1000 новых вещей и тексты, пока не выбран предел знаков. Тексты читаются
   * порциями с передышкой: сервер в это время отвечает другим.
   */
  async function scanPersonal(viewerId: string, rows: readonly Row[], q: string, words: readonly QueryWord[], stems: ReadonlyMap<string, string>) {
    const found: { row: Row; title: string | null; rank: number; snippet: string | null }[] = [];
    const names = await titles(viewerId, rows);
    if (names === null) return { found, state: 'locked' as PersonalScan };
    const matcher = textMatcher(words, stems);
    const part = q.normalize('NFC').toLowerCase();
    const left: { row: Row; name: string }[] = [];
    for (const row of rows) {
      // У открытого через «поделиться» имя лежит открыто, а текст — нет: по словам внутри его находит только автор (5.26).
      const name = row.hidden ? names.get(row.id) : row.title;
      if (name === undefined) continue;
      if (name.normalize('NFC').toLowerCase().includes(part) || matcher.all(name.normalize('NFC'))) found.push({ row, title: name, rank: 1, snippet: null });
      else if (row.kind === 'file') left.push({ row, name });
    }
    let state: PersonalScan = rows.length >= BASE_LIMITS.personalThings ? 'partial' : 'ok';
    const sizes = new Map(
      (
        await pool.query<{ id: string; chars: number }>(
          `SELECT "id", "chars" FROM "file_text" WHERE "id" = ANY($1::uuid[]) AND "textSealed" IS NOT NULL`,
          [left.map((x) => x.row.id)],
        )
      ).rows.map((x) => [x.id, x.chars]),
    );
    let chars = 0;
    const take = left.filter(({ row }) => {
      const n = sizes.get(row.id);
      if (n === undefined) return false;
      if (chars + n > BASE_LIMITS.personalChars) {
        state = 'partial';
        return false;
      }
      chars += n;
      return true;
    });
    for (let i = 0; i < take.length; i += 10) {
      const batch = take.slice(i, i + 10);
      const r = await pool.query<{ id: string; textSealed: Buffer; sealedKey: Buffer }>(
        `SELECT x."id", x."textSealed", f."sealedKey" FROM "file_text" x JOIN "file" f ON f."id" = x."id"
          WHERE x."id" = ANY($1::uuid[]) AND x."textSealed" IS NOT NULL AND f."sealedKey" IS NOT NULL`,
        [batch.map((x) => x.row.id)],
      );
      let opened: Uint8Array[];
      try {
        if (!keys) throw new KeysUnavailableError('не подключено');
        opened = await keys.decryptPersonalMany(viewerId, r.rows.map((x) => new Uint8Array(x.sealedKey)));
      } catch (err) {
        if (!vaultShut(err)) throw err;
        // Хранилище заперли посреди просмотра: найденное до этого остаётся.
        return { found, state: 'locked' as PersonalScan };
      }
      for (const [n, x] of r.rows.entries()) {
        const one = batch.find((b) => b.row.id === x.id);
        if (!one) continue;
        const text = openText(x.textSealed, Buffer.from(opened[n] as Uint8Array), x.id);
        if (matcher.all(`${one.name.normalize('NFC')} ${text}`)) {
          const at = matcher.first(text);
          found.push({ row: one.row, title: one.name, rank: 2, snippet: at < 0 ? null : snippetAt(text, at) });
        }
        await breathe();
      }
    }
    return { found, state };
  }

  /** Отрывок вокруг слова: текст читается кусками, до первого совпадения. */
  async function snippetOf(id: string, matcher: ReturnType<typeof textMatcher>): Promise<string | null> {
    const step = 100_000;
    for (let from = 1; from <= BASE_LIMITS.fileChars; from += step) {
      const r = await pool.query<{ part: string | null }>('SELECT substr("text", $2, $3) AS "part" FROM "file_text" WHERE "id" = $1', [id, from, step]);
      const part = r.rows[0]?.part ?? '';
      const at = part === '' ? -1 : matcher.first(part);
      if (at >= 0) return snippetAt(part, at);
      if (part.length < step) return null;
    }
    return null;
  }

  async function search(viewerId: string, input: BaseQuery): Promise<BaseResult<BasePage>> {
    const bad = (field: string): BaseResult<BasePage> => ({ ok: false, error: 'bad-request', field });
    const q = (input.q ?? '').trim();
    if (q.length > QUERY_LIMITS.chars || q.includes('\0')) return bad('q');
    const words = queryWords(q);
    if (words.length > QUERY_LIMITS.words) return bad('q');
    const limit = input.limit ?? BASE_LIMITS.page;
    if (!Number.isInteger(limit) || limit < 1 || limit > BASE_LIMITS.pageMax) return bad('limit');
    if (input.types?.some((t) => t !== MESSAGE_TYPE && !isThingKind(t) && !(FILE_TYPES as readonly string[]).includes(t))) return bad('type');
    if (input.subtypes?.some((s) => s.length < 1 || s.length > 100 || s.includes('\0'))) return bad('subtype');
    if (input.author !== undefined && input.author !== 'me' && !isUuid(input.author)) return bad('author');
    const cursor = input.cursor === undefined ? null : /^([012])(m?)\.([0-9a-f-]{36})$/.exec(input.cursor);
    if (input.cursor !== undefined && (cursor === null || !isUuid(cursor[3] as string) || (cursor[2] === 'm' && cursor[1] !== '2'))) return bad('cursor');
    if (!isUuid(viewerId)) return { ok: true, value: { items: [], next: null, personal: 'ok' } };

    // Сообщения — только в поиске по словам и когда отбор их допускает.
    const things = input.types?.filter((t) => t !== MESSAGE_TYPE) ?? [];
    const onlyMessages = things.length === 0 && (input.types?.length ?? 0) > 0;
    const withMessages = q !== '' && (input.types === undefined || input.types.length === 0 || input.types.includes(MESSAGE_TYPE)) && (input.subtypes?.length ?? 0) === 0;

    const read = await reading(async (client) => {
      const access = await loadAccess(client, viewerId);
      const tree = await loadTree(client, access);
      if (input.category !== undefined && (!isUuid(input.category) || !tree.visible(input.category.toLowerCase()))) return 'bad-category' as const;
      const stems = await stemsOf(client, words);

      const params: unknown[] = [viewerId, access.master];
      const p = (v: unknown): string => `$${params.push(v)}`;
      const where: string[] = ['NOT t."system"'];
      /** Отбор, который у сообщения берётся от его чата. */
      const chatWhere: string[] = [];
      if (onlyMessages) where.push('false');
      else if (things.length > 0) where.push(`t."type" = ANY(${p(things)}::text[])`);
      if (input.subtypes && input.subtypes.length > 0) where.push(`t."subtype" = ANY(${p(input.subtypes)}::text[])`);
      if (input.category !== undefined) {
        chatWhere.push(`EXISTS (
          WITH RECURSIVE down(id) AS (
            SELECT ${p(input.category)}::uuid UNION SELECT c."id" FROM "category" c JOIN down ON c."parentId" = down.id
          )
          SELECT 1 FROM "thing_category" tc JOIN down ON tc."categoryId" = down.id WHERE tc."thingId" = t."id")`);
      }
      if (input.author !== undefined) chatWhere.push(`t."authorId" = ${p(input.author === 'me' ? viewerId : input.author)}::uuid`);
      where.push(...chatWhere);
      if (input.from !== undefined) where.push(`t."createdAt" >= ${p(input.from)}`);
      if (input.to !== undefined) where.push(`t."createdAt" < ${p(input.to)}`);
      // Поля закрытой вещи отбором не раскрываются.
      const closedToo = q !== '' && input.category === undefined && input.author === undefined && input.from === undefined && input.to === undefined;
      const filters = where.join(' AND ');
      const open = opens('t', '$1', '$2');

      let from = `"thing" t`;
      let rank = '0';
      let seen = open;
      if (q !== '') {
        const parts: string[] = [];
        const english = words.filter((w) => w.rule === 'english').map((w) => w.word);
        const simple = words.filter((w) => w.rule !== 'english').map((w) => (w.rule === 'prefix' ? `${w.start}:*` : w.start));
        if (english.length > 0) parts.push(`to_tsquery('english', ${p(english.join(' & '))})`);
        if (simple.length > 0) parts.push(`to_tsquery('simple', ${p(simple.join(' & '))})`);
        const query = parts.join(' && ');
        // Кандидаты — из двух индексов и по части названия; право и отбор — ниже, в этом же запросе.
        from = `(SELECT h."id", min(h."rank") AS "rank" FROM (
            SELECT n."id", 1 AS "rank" FROM "thing" n WHERE normalize(n."title", NFC) ILIKE ${p(likePattern(q.normalize('NFC')))}
            ${query === '' ? '' : `UNION ALL SELECT n."id", 1 FROM "thing" n WHERE ${searchWords('n."title"')} @@ (${query})
            UNION ALL SELECT x."id", 2 FROM "file_text" x WHERE x."words" @@ (${query})`}
          ) h GROUP BY h."id") hit JOIN "thing" t ON t."id" = hit."id"`;
        rank = 'hit."rank"';
        // Личные названия в базе — код вида, а не имя: их смотрит scanPersonal.
        seen = `NOT ${HIDDEN_TITLE} AND (${open}${closedToo ? ` OR (hit."rank" = 1 AND ${titleVisible('t')})` : ''})`;
      }
      let after = '';
      let start: { rank: number; at: bigint; id: string } | null = null;
      if (cursor !== null) {
        // Место прошлой страницы — по id: дата закрытой вещи в курсоре не видна.
        const id = cursor[3] as string;
        let at: bigint | undefined;
        if (cursor[2] === 'm') at = (await messagePlace(client, viewerId, access.master, id))?.at;
        else {
          const c = await client.query<{ at: string }>(
            `SELECT ${MICROS('t')}::text AS "at" FROM "thing" t WHERE t."id" = $3 AND NOT t."system" AND (${open} OR ${titleVisible('t')})`,
            [viewerId, access.master, id],
          );
          if (c.rows[0] !== undefined) at = BigInt(c.rows[0].at);
        }
        if (at === undefined) return 'bad-cursor' as const;
        start = { rank: Number(cursor[1]), at, id };
        const [r, a, i] = [p(start.rank), p(String(at)), p(start.id)];
        after = `AND (${rank} > ${r}::int OR (${rank} = ${r}::int AND (${MICROS('t')} < ${a}::bigint OR (${MICROS('t')} = ${a}::bigint AND t."id" > ${i}::uuid))))`;
      }
      const rows = (
        await client.query<Row>(
          `SELECT ${COLUMNS}, ${open} AS "open", ${rank}::int AS "rank" FROM ${from} ${JOINS}
            WHERE ${filters} AND (${seen}) ${after}
            ORDER BY ${q === '' ? '' : `${rank}, `}${MICROS('t')} DESC, t."id" LIMIT ${limit + 1}`,
          params,
        )
      ).rows;
      let own: Row[] = [];
      if (q !== '') {
        const { clauses: again, params: mine } = rebind(where, params);
        own = (
          await client.query<Row>(
            `SELECT ${COLUMNS}, true AS "open", 0 AS "rank" FROM "thing" t ${JOINS}
              WHERE ${again.join(' AND ')} AND t."authorId" = $1 AND ((${HIDDEN_TITLE} AND coalesce(f."nameSealed", ch."titleSealed") IS NOT NULL) OR ${sharedPersonal('t', 'f')} OR t."titleOpen")
                AND ${opens('t', '$1', '$2')}
              ORDER BY t."createdAt" DESC, t."id" LIMIT ${BASE_LIMITS.personalThings}`,
            mine,
          )
        ).rows;
      }
      const matcher = textMatcher(words, stems);
      let spots: MessageSpot[] = [];
      if (withMessages && !matcher.empty) {
        // Автор и категория — у чата, дата — у самого сообщения.
        const { clauses, params: bound } = rebind(chatWhere, params);
        const chats = await searchableChats(client, viewerId, ['true', ...clauses].join(' AND '), bound);
        spots = await messageSpots(client, chats, { start: start !== null && start.rank === 2 ? start : null, from: input.from, to: input.to });
      }
      return { tree, matcher, stems, rows, own, start, spots };
    }).catch((err: unknown) => {
      if (isTimeout(err)) return 'busy' as const;
      throw err;
    });
    if (read === 'bad-cursor') return bad('cursor');
    if (typeof read === 'string') return { ok: false, error: read };
    const { tree, matcher, stems, rows, own, start, spots } = read;

    interface ThingHit {
      readonly row: Row;
      readonly rank: number;
      readonly title: string | null;
      readonly snippet: string | null;
      readonly personal: boolean;
    }
    interface Place {
      readonly rank: number;
      readonly at: bigint;
      readonly id: string;
    }
    /** Найденное с местом в выдаче: вещь или сообщение. */
    type Hit = Place & ({ readonly thing: ThingHit } | { readonly message: MessageHit });
    const thingHit = (h: ThingHit): Hit => ({ rank: h.rank, at: BigInt(h.row.at), id: h.row.id, thing: h });
    /** Порядок выдачи: ранг, новые первыми, id. */
    const order = (a: Place, b: Place): number => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      if (a.at !== b.at) return a.at > b.at ? -1 : 1;
      return a.id === b.id ? 0 : a.id < b.id ? -1 : 1;
    };
    let personal: PersonalScan = 'ok';
    let hits: Hit[];
    let stoppedAt: MessagePlace | null = null;
    if (q === '') {
      const names = await titles(viewerId, rows);
      if (names === null) personal = 'locked';
      hits = rows.map((row) => thingHit({ row, rank: 0, title: !row.hidden ? row.title : (names?.get(row.id) ?? null), snippet: null, personal: false }));
    } else {
      const scan = await scanPersonal(viewerId, own, q, words, stems);
      personal = scan.state;
      const listed = new Set(rows.map((r) => r.id));
      const mine = scan.found.filter((f) => !listed.has(f.row.id)).map((f) => thingHit({ ...f, personal: true })).filter((h) => start === null || order(start, h) < 0);
      const messages = await scanMessages(pool, keys, spots, matcher, limit + 1);
      if (messages.locked) personal = 'locked';
      else if (messages.stoppedAt !== null && personal === 'ok') personal = 'partial';
      stoppedAt = messages.stoppedAt;
      hits = [
        ...rows.map((row) => thingHit({ row, rank: row.rank, title: row.title, snippet: null, personal: false })),
        ...mine,
        ...messages.found.map((m): Hit => ({ rank: 2, at: m.at, id: m.id, message: m })),
      ].sort(order);
      if (stoppedAt !== null) {
        // Дальше места остановки сообщений не видели: старшее по дате — на следующей странице, иначе порядок собьётся.
        const stop: Place = { rank: 2, ...stoppedAt };
        hits = hits.filter((h) => order(h, stop) <= 0);
      }
    }
    const page = hits.slice(0, limit);
    const chatTitles = await titlesOfChats(viewerId, page.flatMap((h) => ('message' in h ? [h.message.chatId] : [])));
    const archived = await archivedChats(page.flatMap((h) => ('message' in h ? [h.message.chatId] : h.thing.row.kind === 'chat' && h.thing.row.open ? [h.id] : [])));
    const mark = (id: string) => (archived.has(id) ? { archived: true as const } : {});
    const items: (BaseItem | BaseClosedItem | BaseMessageItem)[] = [];
    for (const h of page) {
      if ('message' in h) {
        const { chatId, role, createdAt, snippet } = h.message;
        items.push({ access: true, kind: MESSAGE_TYPE, chatId, messageId: h.id, title: chatTitles.get(chatId) ?? null, role, createdAt, match: 'text', snippet, ...mark(chatId) });
        continue;
      }
      const { row, title } = h.thing;
      if (!row.open) {
        items.push({ access: false, id: row.id, kind: row.kind, type: row.type, subtype: row.subtype, title: row.title });
        continue;
      }
      const snippet = h.rank === 2 && !h.thing.personal ? await snippetOf(row.id, matcher) : h.thing.snippet;
      items.push({ ...(await shown(row, title, tree)), match: h.rank === 1 ? 'title' : h.rank === 2 ? 'text' : null, snippet, ...mark(row.id) });
    }
    const last = page.at(-1);
    let next: string | null = null;
    if (hits.length > limit && last) next = `${last.rank}${'message' in last ? 'm' : ''}.${last.id}`;
    else if (stoppedAt !== null) next = `2m.${stoppedAt.id}`;
    return { ok: true, value: { items, next, personal } };
  }

  /** Ключ байтов: null — файл не личный. */
  async function sourceKey(row: { readonly sealedKey: Buffer | null; readonly plainKey: Buffer | null; readonly authorId: string }): Promise<Pick<TextSource, 'key' | 'sealed'> | 'locked'> {
    if (row.sealedKey === null) return { key: row.plainKey, sealed: false };
    try {
      if (!keys) throw new KeysUnavailableError('не подключено');
      return { key: Buffer.from(await keys.decryptPersonal(row.authorId, new Uint8Array(row.sealedKey))), sealed: true };
    } catch (err) {
      if (!vaultShut(err)) throw err;
      return 'locked';
    }
  }

  return {
    search,

    async card(viewerId, id) {
      if (!isUuid(viewerId) || !isUuid(id)) return { ok: false, error: 'not-found' };
      const got = await reading(async (client) => {
        const access = await loadAccess(client, viewerId);
        const r = await client.query<Row & { chatId: string | null; text: FileTextState | null }>(
          `SELECT ${COLUMNS}, ${opens('t', '$1', '$2')} AS "open", 0 AS "rank", x."state" AS "text",
                  (SELECT ct."id" FROM "thing" ct WHERE ct."id" = f."chatId" AND ${opens('ct', '$1', '$2')}) AS "chatId"
             FROM "thing" t ${JOINS} LEFT JOIN "file_text" x ON x."id" = t."id"
            WHERE t."id" = $3 AND NOT t."system" AND (${opens('t', '$1', '$2')} OR ${titleVisible('t')})`,
          [viewerId, access.master, id],
        );
        return { row: r.rows[0], tree: await loadTree(client, access) };
      });
      const { row, tree } = got;
      if (row === undefined) return { ok: false, error: 'not-found' };
      if (!row.open) return { ok: false, error: 'forbidden' };
      const title = !row.hidden ? row.title : ((await titles(viewerId, [row]))?.get(row.id) ?? null);
      return { ok: true, value: { ...(await shown(row, title, tree)), chatId: row.chatId, text: row.mime === null ? null : (row.text ?? 'pending') } };
    },

    async hasPendingText() {
      const r = await pool.query(
        `SELECT 1 FROM "file" f JOIN "thing" t ON t."id" = f."id"
          WHERE f."state" = 'ready' AND t."deletedAt" IS NULL AND ${WAITS_FOR_TEXT} LIMIT 1`,
      );
      return r.rows.length > 0;
    },

    async pendingText(id) {
      if (!isUuid(id)) return 'done';
      const r = await pool.query<{ state: string; pending: boolean; mime: string; sizeBytes: string; sealedKey: Buffer | null; plainKey: Buffer | null; authorId: string }>(
        `SELECT f."state", ${WAITS_FOR_TEXT} AS "pending", f."mime", f."sizeBytes"::text AS "sizeBytes", f."sealedKey", f."plainKey", t."authorId"
           FROM "file" f JOIN "thing" t ON t."id" = f."id" WHERE f."id" = $1 AND t."deletedAt" IS NULL`,
        [id],
      );
      const row = r.rows[0];
      if (row === undefined || !row.pending || row.state === 'quarantined') return 'done';
      if (row.state !== 'ready') return 'waiting';
      const source = await sourceKey(row);
      return source === 'locked' ? 'waiting' : { id: id.toLowerCase(), mime: row.mime, sizeBytes: Number(row.sizeBytes), ...source };
    },

    async nextPendingText(after, sealed) {
      const r = await pool.query<{ id: string; mime: string; sizeBytes: string; sealedKey: Buffer | null; plainKey: Buffer | null; authorId: string }>(
        `SELECT f."id", f."mime", f."sizeBytes"::text AS "sizeBytes", f."sealedKey", f."plainKey", t."authorId" FROM "file" f JOIN "thing" t ON t."id" = f."id"
          WHERE f."state" = 'ready' AND t."deletedAt" IS NULL AND ${WAITS_FOR_TEXT}
            AND ($1::uuid IS NULL OR f."id" > $1::uuid) AND ($2::boolean OR f."sealedKey" IS NULL)
          ORDER BY f."id" LIMIT 1`,
        [after, sealed],
      );
      const row = r.rows[0];
      if (row === undefined) return null;
      const source = await sourceKey(row);
      return { id: row.id, source: source === 'locked' ? source : { id: row.id, mime: row.mime, sizeBytes: Number(row.sizeBytes), ...source } };
    },

    async saveText(id, raw, truncated, key, about = {}) {
      const clean = (raw ?? '').replaceAll('\0', ' ').replaceAll('\u00ad', '').toWellFormed().normalize('NFC').trim();
      let text = clean.length > BASE_LIMITS.fileChars ? clean.slice(0, BASE_LIMITS.fileChars).toWellFormed() : clean;
      let cut = truncated || text.length < clean.length;
      const used = await pool.query<{ n: string }>('SELECT coalesce(sum("chars"), 0)::text AS "n" FROM "file_text" WHERE "id" <> $1', [id]);
      if (Number(used.rows[0]?.n ?? 0) + text.length > BASE_LIMITS.totalChars) text = '';
      const none = async (): Promise<FileTextState> => {
        await pool.query(`INSERT INTO "file_text" ("id", "state", "chars", "view", "why") VALUES ($1, 'none', 0, ${TEXT_VIEW}, $2) ${RENEW}`, [id, about.why ?? 'unreadable']);
        return 'none';
      };
      if (text === '') return none();
      if (key !== null) {
        const state = cut ? 'truncated' : 'ready';
        await pool.query(
          // Пока текст извлекали, файл могли назвать рабочим (5.15): тогда шифротекст не пишется, файл разберут заново.
          `INSERT INTO "file_text" ("id", "state", "chars", "textSealed", "view", "isTable")
           SELECT f."id", $2, $3, $4, ${TEXT_VIEW}, $5 FROM "file" f WHERE f."id" = $1 AND f."sealedKey" IS NOT NULL ${RENEW}`,
          [id, state, text.length, sealText(text, key, id), about.table ?? false],
        );
        return state;
      }
      // Список слов у PostgreSQL — до 1 МБ. Не поместился — берём начало текста вдвое короче.
      for (;;) {
        const state = cut ? 'truncated' : 'ready';
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          // Замок названия: переименование в это время подождёт и пересчитает слова само.
          const t = await client.query<{ title: string; type: string; subtype: string | null }>('SELECT "title", "type", "subtype" FROM "thing" WHERE "id" = $1 FOR NO KEY UPDATE', [id]);
          // По имени подтип не нашёлся — может назвать первая строка текста (5.10, Т16.34).
          if (t.rows[0]?.type === SUBTYPED && t.rows[0].subtype === null) {
            const subtype = recognizeSubtype(await loadSubtypes(client), t.rows[0].title, text);
            if (subtype !== null) await client.query('UPDATE "thing" SET "subtype" = $2 WHERE "id" = $1', [id, subtype]);
          }
          await client.query(`SELECT length(${searchWords('$1::text')})`, [`${ROOM} ${text}`]);
          await client.query(
            `INSERT INTO "file_text" ("id", "state", "chars", "text", "words", "view", "isTable")
             SELECT t."id", $2, $3, $4, ${searchWords(`t."title" || ' ' || $4::text`)}, ${TEXT_VIEW}, $5 FROM "thing" t WHERE t."id" = $1
             ${RENEW}`,
            [id, state, text.length, text, about.table ?? false],
          );
          await client.query('COMMIT');
          return state;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => undefined);
          if ((err as { code?: unknown } | null)?.code !== '54000' || text.length < 1000) throw err;
          text = text.slice(0, Math.floor(text.length / 2)).toWellFormed();
          cut = true;
        } finally {
          client.release();
        }
      }
    },
  };
}

/** Разобранное прежним видом заменяется целиком, разобранное нынешним — нет. */
const RENEW = `ON CONFLICT ("id") DO UPDATE SET "state" = excluded."state", "chars" = excluded."chars", "text" = excluded."text", "words" = excluded."words",
  "textSealed" = excluded."textSealed", "view" = excluded."view", "why" = excluded."why", "isTable" = excluded."isTable" WHERE "file_text"."view" < ${TEXT_VIEW}`;

/** Запас в списке слов под новое название: 300 разных знаков словами по одному — больше любого названия. */
const ROOM = Array.from({ length: 300 }, (_, i) => `${String.fromCodePoint(0x4e00 + i)}${String.fromCodePoint(0x4e00 + i)}`).join(' ');
