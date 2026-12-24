// Поиск по тексту сообщений чатов (карточка 5.11; Т04.03, Т05.25, Т16.24, Т16.38; договор #274 7949833051, решение
// 7950040173). Личные сообщения — шифротекст ключом владельца: читаются от новых к старым, расшифровываются порциями и
// сравниваются в памяти. Ни текста, ни слов из него в базу не пишем. Поиск останавливается, когда страница набрана.
import { setImmediate as breathe } from 'node:timers/promises';
import type pg from 'pg';
import { messageText, openTranscripts } from './chats.js';
import { KeysUnavailableError, keysPortions, vaultShut, type PersonalKeys } from './personal-key.js';
import { snippetAt, type TextMatcher } from './search-words.js';
import { opens } from './things.js';

/** Пределы одного запроса (выбор исполнителя, приняты в #274 7950040173): дальше — следующая страница. */
export const CHAT_SEARCH_LIMITS = {
  messages: 40_000,
  /** Байтов содержимого, у личного — шифротекста. */
  bytes: 100 * 1024 * 1024,
  /** Порций сразу. */
  parallel: 2,
} as const;

/** Место в выдаче внутри найденного по тексту: время в микросекундах и id. */
export interface MessagePlace {
  readonly at: bigint;
  readonly id: string;
}

/** Сообщение, которое предстоит посмотреть: без содержимого. */
export interface MessageSpot extends MessagePlace {
  readonly personal: boolean;
  readonly bytes: number;
}

export interface MessageHit extends MessagePlace {
  readonly chatId: string;
  readonly role: 'person' | 'agent';
  readonly createdAt: Date;
  readonly snippet: string;
}

export interface MessageScan {
  readonly found: MessageHit[];
  /** Хранилище ключей заперто: личные сообщения не просмотрены. */
  readonly locked: boolean;
  /** Дошли до предела: дальше этого места не смотрели. */
  readonly stoppedAt: MessagePlace | null;
}

const MICROS = `(extract(epoch FROM m."createdAt") * 1000000)::bigint`;
/** Что ищем: слова человека и агента. Ответ, который ещё пишется, — нет: отрывок устарел бы сразу. Заменённое (6.48) не читает никто. */
const SEARCHED = `m."role" IN ('person', 'agent') AND m."status" <> 'streaming' AND m."replacedBy" IS NULL`;

/**
 * Искать по словам только в своих чатах; выданный поимённо находится по названию. Чужие доступные чаты (Т05.40) включает
 * 5.15: границы, которые поиск обязан соблюсти, — закрытая прежняя часть и закрытые ответы — появляются там (#274 7985804138).
 */
const OWN_CHATS_ONLY: boolean = true;

/**
 * Чаты, в которых человек ищет: свои; открывает по правилу вещей и вправе читать переписку (openTranscripts). where — отбор по
 * вещи чата t; $1 и $2 в нём — смотрящий и Мастер ли он.
 */
export async function searchableChats(client: pg.PoolClient, viewerId: string, where: string, params: readonly unknown[]): Promise<string[]> {
  const r = await client.query<{ id: string }>(`SELECT t."id" FROM "thing" t WHERE t."kind" = 'chat' AND NOT t."system" AND ${opens('t', '$1', '$2')}${OWN_CHATS_ONLY ? ` AND t."authorId" = $1` : ''} AND ${where}`, [...params]);
  return [...(await openTranscripts(client, viewerId, r.rows.map((x) => x.id)))];
}

/** Место сообщения для следующей страницы; не ищется в нём, чужое или нет такого — null. */
export async function messagePlace(client: pg.PoolClient, viewerId: string, master: boolean, id: string): Promise<MessagePlace | null> {
  const r = await client.query<{ at: string; chatId: string }>(`SELECT ${MICROS}::text AS "at", m."chatId" FROM "chat_message" m WHERE m."id" = $1 AND ${SEARCHED}`, [id]);
  const m = r.rows[0];
  if (m === undefined) return null;
  const open = await searchableChats(client, viewerId, 't."id" = $3', [viewerId, master, m.chatId]);
  return open.length > 0 ? { at: BigInt(m.at), id } : null;
}

/** Сообщения этих чатов от новых к старым после места start, на одно больше предела. */
export async function messageSpots(
  client: pg.PoolClient,
  chatIds: readonly string[],
  o: { readonly start: MessagePlace | null; readonly from?: Date | undefined; readonly to?: Date | undefined },
): Promise<MessageSpot[]> {
  if (chatIds.length === 0) return [];
  const r = await client.query<{ id: string; at: string; personal: boolean; bytes: number }>(
    `SELECT m."id", ${MICROS}::text AS "at", m."sealed" IS NOT NULL AS "personal",
            coalesce(octet_length(m."sealed"), pg_column_size(m."parts")) AS "bytes"
       FROM "chat_message" m
      WHERE m."chatId" = ANY($1::uuid[]) AND ${SEARCHED}
        AND ($2::timestamptz IS NULL OR m."createdAt" >= $2) AND ($3::timestamptz IS NULL OR m."createdAt" < $3)
        AND ($4::bigint IS NULL OR ${MICROS} < $4 OR (${MICROS} = $4 AND m."id" > $5::uuid))
      ORDER BY m."createdAt" DESC, m."id" LIMIT ${CHAT_SEARCH_LIMITS.messages + 1}`,
    [chatIds, o.from ?? null, o.to ?? null, o.start === null ? null : String(o.start.at), o.start?.id ?? null],
  );
  return r.rows.map((x) => ({ id: x.id, at: BigInt(x.at), personal: x.personal, bytes: x.bytes }));
}

/** Сколько из spots смотрим за один запрос: до предела по числу и по объёму, но не меньше одного. */
export function withinLimits(spots: readonly MessageSpot[], limits: { readonly messages: number; readonly bytes: number } = CHAT_SEARCH_LIMITS): number {
  let bytes = 0;
  let n = 0;
  for (const s of spots) {
    bytes += s.bytes;
    if (n > 0 && (n >= limits.messages || bytes > limits.bytes)) break;
    n += 1;
  }
  return n;
}

/** Просмотреть spots по порядку, пока не найдётся enough сообщений. */
export async function scanMessages(
  pool: pg.Pool,
  keys: PersonalKeys | undefined,
  viewerId: string,
  spots: readonly MessageSpot[],
  matcher: TextMatcher,
  enough: number,
): Promise<MessageScan> {
  const take = withinLimits(spots);
  const portions = keysPortions(spots.slice(0, take).map((s) => s.bytes));
  const found: MessageHit[] = [];
  let locked = false;

  async function look(from: number, to: number): Promise<MessageHit[]> {
    const wanted = spots.slice(from, to).filter((s) => !(s.personal && locked));
    if (wanted.length === 0) return [];
    const r = await pool.query<{ id: string; chatId: string; role: 'person' | 'agent'; createdAt: Date; formatVersion: number; sealed: Buffer | null; parts: unknown }>(
      `SELECT m."id", m."chatId", m."role", m."createdAt", m."formatVersion", m."sealed", m."parts" FROM "chat_message" m WHERE m."id" = ANY($1::uuid[])`,
      [wanted.map((s) => s.id)],
    );
    const sealed = r.rows.filter((x) => x.sealed !== null);
    const opened = new Map<string, unknown>();
    if (sealed.length > 0) {
      try {
        if (!keys) throw new KeysUnavailableError('не подключено');
        const plain = await keys.decryptPersonalMany(viewerId, sealed.map((x) => new Uint8Array(x.sealed as Buffer)));
        for (const [i, x] of sealed.entries()) opened.set(x.id, JSON.parse(Buffer.from(plain[i] as Uint8Array).toString('utf8')));
      } catch (err) {
        if (!vaultShut(err)) throw err;
        // Заперли до поиска или посреди него: найденное остаётся, открытые сообщения смотрим дальше.
        locked = true;
      }
    }
    const rows = new Map(r.rows.map((x) => [x.id, x]));
    const hits: MessageHit[] = [];
    for (const s of wanted) {
      const row = rows.get(s.id);
      // Удалено за время поиска или не расшифровано.
      if (row === undefined || (row.sealed !== null && !opened.has(s.id))) continue;
      const text = messageText(row.formatVersion, row.sealed !== null ? opened.get(s.id) : row.parts).normalize('NFC');
      if (!matcher.all(text)) continue;
      const at = matcher.first(text);
      hits.push({ id: s.id, at: s.at, chatId: row.chatId, role: row.role, createdAt: row.createdAt, snippet: snippetAt(text, Math.max(0, at)) });
    }
    await breathe();
    return hits;
  }

  let seen = 0;
  for (let i = 0; i < portions.length && found.length < enough; i += CHAT_SEARCH_LIMITS.parallel) {
    const wave = portions.slice(i, i + CHAT_SEARCH_LIMITS.parallel);
    for (const hits of await Promise.all(wave.map((p) => look(p.from, p.to)))) found.push(...hits);
    seen = wave.at(-1)?.to ?? seen;
  }
  const last = spots[seen - 1];
  return { found, locked, stoppedAt: found.length < enough && seen < spots.length && last !== undefined ? { at: last.at, id: last.id } : null };
}
