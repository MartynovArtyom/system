// Личный чат: открыть с подтверждением и вернуть «личное» (карточка 5.15; Т05.27, Т05.29–Т05.38, Т11.36; договор #290 7960013098, решение
// тимлида там же). Содержимое не перешифровывается: оно остаётся закрытым ключом автора, меняется только то, кому сервер его
// расшифровывает. chat."personal" — зашифровано ключом владельца, thing."personalOrigin" — закрыто от всех, кроме него.
// Какие прежние ответы закрыты остальным (Т05.33, Т05.39, Т05.43), считает answer-sources.ts — при показе, для каждого читателя.
// Обычная правка вещи (things.ts) личному чату видимость не меняет и доступа к нему не даёт: это делают только здесь.
import { createHash } from 'node:crypto';
import type pg from 'pg';
import { createAccessRequests } from './access-requests.js';
import { DEFAULT_HIDE, firstShut, isHideAnswers, namedByLine, shutAnswers, type HideAnswers, type ShutAnswer } from './answer-sources.js';
import { loadAccess, loadTree, lockAccess } from './access.js';
import { SEALED_CHAT_TITLE } from './chats.js';
import { changeOf, circleOf, rolesOf, seenBy, type ChangedCircle, type Circle, type PersonRef, type Seen } from './circle.js';
import { isUuid, type Journal, type JournalActor } from './journal.js';
import { KeysUnavailableError, type PersonalKeys } from './personal-key.js';
import { giveAccess, historyFrom, isMasterSql, isVisibility, opens, readsTranscript, type ThingKind, type ThingVisibility } from './things.js';

/** Что открыть остальным, делая чат «публичным»: всю переписку или только написанное после (Т05.34). */
export const OPENING_HISTORIES = ['all', 'new'] as const;
export type OpeningHistory = (typeof OPENING_HISTORIES)[number];

/** Сколько ответов агента закроется в открываемой части (Т05.43). */
export interface HiddenAnswers {
  readonly total: number;
  /** При каждом выборе; закрывается первый такой ответ и все после него. */
  readonly hidden: Readonly<Record<HideAnswers, number>>;
  /** При любом выборе: на что ответ опирался, не записано. */
  readonly unknown: number;
}

/** Сколько личных файлов и других личных чатов могут быть названы в ответах, открытых при «обычно». */
export interface Mentioned {
  readonly files: number;
  readonly chats: number;
}

/** Что человек должен увидеть до подтверждения. */
export interface OpeningNotice {
  readonly visibility: 'public' | 'hidden';
  /** Что откроется; null — человек ещё не выбрал, и подтвердить нельзя (Т05.34). */
  readonly history: OpeningHistory | null;
  readonly seenAfter: Seen;
  /** Кому чат откроется поимённо: и названный сейчас, и те, кому автор выдавал доступ раньше (решение #290, п. 5). */
  readonly named: readonly PersonRef[];
  /** Сколько сообщений и рабочих файлов откроется; пока выбора нет — сколько их в чате. */
  readonly messages: number;
  readonly files: number;
  /** Сколько личных файлов останется закрытыми: на их месте видно «здесь личный файл» (Т05.32). */
  readonly personalFiles: number;
  /** Выбор «какие ответы закрыть», к которому относится confirm. */
  readonly hide: HideAnswers;
  readonly answers: HiddenAnswers;
  readonly mentioned: Mentioned;
  /** Строка подтверждения: относится только к этой видимости, обоим выборам и кругу; null — сначала нужен выбор. */
  readonly confirm: string | null;
}

export type PersonalChatFailure =
  | { readonly ok: false; readonly error: 'not-found' | 'forbidden' | 'bad-person' | 'bad-hide' | 'answer-running' }
  | { readonly ok: false; readonly error: 'confirm-required'; readonly notice: OpeningNotice };
/** null — это не дело личного чата: вещь другая, открывать нечего или человек чат не видит. Отвечает обычная правка вещи. */
export type PersonalChatResult<T> = { readonly ok: true; readonly value: T } | PersonalChatFailure | null;

export interface PersonalChats {
  /** Сменить видимость на эту — дело личного чата, а не обычной правки: такой запрос идёт в setVisibility и один. */
  handles(actor: JournalActor, chatId: string, visibility: unknown, history?: OpeningHistory): Promise<boolean>;
  /**
   * Сменить видимость чата, рождённого личным. С «личное» на другую и с любой на «публичное» — только автор и только со строкой
   * подтверждения из отказа confirm-required; для «публичного» ещё и с выбором history. history: 'all' у чата, где прежнее
   * закрыто, открывает и его (Т05.36). «Личное» возвращает только автор, подтверждение не нужно; закрытый чат — обычная правка.
   */
  setVisibility(actor: JournalActor, chatId: string, visibility: unknown, confirm: unknown, history?: OpeningHistory, hide?: unknown): Promise<PersonalChatResult<ChangedCircle>>;
  /**
   * Поделиться закрытым личным чатом: он становится «скрытым», доступ выдаётся той же транзакцией. Уже открытым — тоже здесь, если
   * новому человеку закрыто больше ответов, чем тем, кто чат читает: автор подтверждает с числами для него (Т05.39).
   */
  share(actor: JournalActor, chatId: string, personId: string, confirm: unknown, hide?: unknown): Promise<PersonalChatResult<void>>;
  /** Сменить выбор у открытого чата (Т05.43), только автор: с any на read — с подтверждением, обратно сразу. */
  setHide(actor: JournalActor, chatId: string, hide: unknown, confirm: unknown): Promise<PersonalChatResult<void>>;
}

interface Row {
  readonly id: string;
  readonly kind: ThingKind;
  readonly title: string;
  readonly authorId: string;
  readonly authorEmail: string;
  readonly visibility: ThingVisibility;
  readonly personalOrigin: boolean;
  readonly titleSealed: Buffer | null;
  readonly openFrom: string | null;
  readonly hideAnswers: HideAnswers | null;
  readonly categoryIds: string[];
  readonly open: boolean;
}

type Closing = Pick<OpeningNotice, 'answers' | 'mentioned'>;

const FORBIDDEN = { ok: false, error: 'forbidden' } as const;
const BAD_HIDE = { ok: false, error: 'bad-hide' } as const;

/** Подтверждение относится к тому, что человек видел: к чату, видимости, выборам и кругу людей и ролей. */
const confirmOf = (id: string, c: Circle, history: OpeningHistory, hide: HideAnswers, everyone: boolean): string =>
  createHash('sha256')
    .update(JSON.stringify([id, c.visibility, history, hide, everyone, [...c.roles].sort(), [...c.people].sort()]))
    .digest('base64url');

export function createPersonalChats(pool: pg.Pool, journal: Journal, keys?: PersonalKeys): PersonalChats {
  const requests = createAccessRequests(pool, journal);

  async function inTransaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async function rowOf(q: pg.Pool | pg.PoolClient, actor: JournalActor, chatId: string, lock: boolean): Promise<Row | null> {
    const master = (await loadAccess(q, actor.id)).master;
    const r = await q.query<Row>(
      `SELECT t."id", t."kind", t."title", t."authorId", u."email" AS "authorEmail", t."visibility", t."personalOrigin", c."titleSealed", c."openFrom", c."hideAnswers",
              ARRAY(SELECT tc."categoryId"::text FROM "thing_category" tc WHERE tc."thingId" = t."id" ORDER BY tc."categoryId") AS "categoryIds",
              ${opens('t', '$2', '$3')} AS "open"
         FROM "chat" c JOIN "thing" t ON t."id" = c."id" JOIN "user" u ON u."id" = t."authorId"
        WHERE c."id" = $1 AND c."personal" AND NOT t."system"${lock ? ' FOR UPDATE OF c, t' : ''}`,
      [chatId, actor.id, master],
    );
    return r.rows[0]?.open === true ? r.rows[0] : null;
  }

  /** Закрыт ли чат сейчас. «Личное» от своей категории открывает его Мастеру, но выход из него — тоже через предупреждение. */
  const shut = (row: Row): boolean => row.personalOrigin || row.visibility === 'personal';

  const about = (row: Row, personalOrigin: boolean) => ({ ...row, personalOrigin, checking: false, bornPersonal: true });

  async function titleOf(row: Row): Promise<string | null> {
    if (row.titleSealed === null) return null;
    if (!keys) throw new KeysUnavailableError('не подключено');
    const v: unknown = JSON.parse(Buffer.from(await keys.decryptPersonal(row.authorId, new Uint8Array(row.titleSealed))).toString('utf8'));
    return typeof v === 'string' ? v : null;
  }

  /** Менять видимость на эту надо с подтверждением: чат закрыт, становится «публичным» или открывается его прежняя часть. */
  const needsConfirm = (row: Row, visibility: ThingVisibility, history: OpeningHistory | undefined): boolean =>
    shut(row) || (visibility === 'public' && row.visibility !== 'public') || (history === 'all' && row.openFrom !== null);

  type Opened = { readonly ok: true; readonly value: ChangedCircle } | PersonalChatFailure | 'title-changed' | null;

  async function openOnce(actor: JournalActor, known: Row, title: string | null, visibility: 'public' | 'hidden', confirm: unknown, chosen: OpeningHistory | undefined, personId: string | null, chosenHide: HideAnswers | undefined): Promise<Opened> {
    return inTransaction(async (client): Promise<Opened> => {
      await lockAccess(client, 'use');
      const row = await rowOf(client, actor, known.id, true);
      // Пока готовились, чат открыли или вернули: решает обычная правка.
      if (row === null || !needsConfirm(row, visibility, chosen)) return null;
      if (row.authorId !== actor.id) return FORBIDDEN;
      const tree = await loadTree(client, await loadAccess(client, actor.id));
      const roles = await rolesOf(client);
      const was = await circleOf(client, tree, row.id, row.categoryIds, row.visibility);
      const people = personId === null || was.people.includes(personId) ? was.people : [...was.people, personId];
      const circle: Circle = { ...(await circleOf(client, tree, row.id, row.categoryIds, visibility)), people };
      const seenAfter = seenBy(about(row, false), roles, circle);
      // «Публичное» — только с выбором самого человека (Т05.34). «Скрытое» открывает всё, что не закрыто прежним выбором.
      const history = chosen ?? (visibility === 'public' && row.visibility !== 'public' ? null : row.openFrom === null ? 'all' : 'new');
      const hide = chosenHide ?? row.hideAnswers ?? DEFAULT_HIDE;
      const expected = history === null ? null : confirmOf(row.id, circle, history, hide, seenAfter.everyone);
      const next = await nextSeq(client, row.id);
      const border = history !== 'new' ? 1 : visibility === 'public' ? next : Number(row.openFrom ?? 1);
      if (expected === null || confirm !== expected) {
        const named = await peopleOf(client, people);
        if (personId !== null && !named.some((p) => p.id === personId)) return { ok: false, error: 'bad-person' };
        const closing = await asOpened(client, row, visibility, personId, async () => closingOf(client, row.id, border, await readersOf(client, row.id)));
        return { ok: false, error: 'confirm-required', notice: { visibility, history, seenAfter, named, ...(await countOf(client, row.id, border)), hide, ...closing, confirm: expected } };
      }
      // Идущий ответ мог начаться с личной памятью автора: закрытый чат открывают после него.
      const running = shut(row) ? await client.query(`SELECT 1 FROM "chat_message" WHERE "chatId" = $1 AND "status" = 'streaming' LIMIT 1`, [row.id]) : { rows: [] };
      if (running.rows.length > 0) return { ok: false, error: 'answer-running' };
      if ((row.titleSealed === null) !== (known.titleSealed === null) || (row.titleSealed !== null && known.titleSealed !== null && !row.titleSealed.equals(known.titleSealed))) return 'title-changed';
      const name = title ?? SEALED_CHAT_TITLE;
      await setBorder(client, row, border);
      await client.query('UPDATE "thing" SET "personalOrigin" = false, "visibility" = $2, "visibilityFrom" = NULL, "title" = $3 WHERE "id" = $1', [row.id, visibility, name]);
      await client.query('UPDATE "chat" SET "hideAnswers" = $2, "sharedFrom" = CASE WHEN $4 THEN $3 ELSE "sharedFrom" END WHERE "id" = $1', [row.id, hide, await nextSeq(client, row.id), shut(row)]);
      const { messages, files } = await countOf(client, row.id, border);
      await journal.record({
        action: 'chat.shared',
        person: { id: actor.id, label: actor.email },
        object: { type: 'thing', id: row.id },
        change: { visibility: { before: shut(row) ? 'personal' : row.visibility, after: visibility }, history: { after: history }, hide: { after: hide }, messages: { after: messages }, files: { after: files } },
      });
      if (personId !== null && !(await giveAccess(client, journal, actor, { id: row.id, kind: row.kind, title: name }, personId))) throw new Error('личный чат: человек пропал под замком');
      const before = seenBy(about(row, row.personalOrigin), roles, was);
      return { ok: true, value: { change: changeOf(before, seenAfter), before, after: seenAfter } };
    });
  }

  const peopleOf = async (client: pg.PoolClient, ids: readonly string[]): Promise<PersonRef[]> =>
    (await client.query<PersonRef>('SELECT "id", "email" FROM "user" WHERE "id" = ANY($1::uuid[]) ORDER BY "email", "id"', [ids])).rows;

  /** Кто читает чат сейчас, кроме автора. */
  async function readersOf(client: pg.PoolClient, chatId: string): Promise<string[]> {
    const r = await client.query<{ id: string }>(
      `SELECT u."id" FROM "chat" c JOIN "thing" t ON t."id" = c."id" CROSS JOIN "user" u WHERE c."id" = $1 AND u."id" <> c."ownerId" AND ${readsTranscript('c', 't', 'u."id"', isMasterSql('u."id"'))}`,
      [chatId],
    );
    return r.rows.map((x) => x.id);
  }

  /** Посмотреть, как будет после открытия, и вернуть как было: числа считаются тем же правилом, по которому потом закрываются ответы. */
  async function asOpened<T>(client: pg.PoolClient, row: Row, visibility: ThingVisibility, personId: string | null, look: () => Promise<T>): Promise<T> {
    await client.query('SAVEPOINT as_opened');
    await client.query('UPDATE "thing" SET "personalOrigin" = false, "visibility" = $2 WHERE "id" = $1', [row.id, visibility]);
    if (personId !== null) await client.query('INSERT INTO "thing_access" ("thingId", "userId", "grantedById") VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [row.id, personId, row.authorId]);
    const seen = await look();
    await client.query('ROLLBACK TO SAVEPOINT as_opened');
    return seen;
  }

  /** Ответы агента с номера border: сколько закроется людям readers. Закрытое хотя бы одному считается закрытым. */
  async function closingOf(client: pg.PoolClient, chatId: string, border: number, readers: readonly string[]): Promise<Closing> {
    const of = async (hide: HideAnswers): Promise<ReadonlyMap<string, ShutAnswer>> => {
      const all = (await shutAnswers(client, [chatId], readers, hide)).get(chatId.toLowerCase()) ?? new Map<string, ShutAnswer>();
      return new Map([...all].filter(([, a]) => a.seq >= border));
    };
    const [usual, strict] = [await of('read'), await of('any')];
    const r = await client.query<{ n: number }>(`SELECT count(*)::int AS "n" FROM "chat_message" m WHERE m."chatId" = $1 AND m."role" = 'agent' AND m."seq" >= $2`, [chatId, border]);
    const total = r.rows[0]?.n ?? 0;
    const [read, any, unknown] = [usual.size, strict.size, [...usual.values()].filter((a) => a.unknown).length];
    // Все открытые ответы закрыты и при «обычно» — называть уже нечего.
    const mentioned = read === total ? { files: 0, chats: 0 } : await namedByLine(client, chatId, readers, firstShut(usual));
    return { answers: { total, hidden: { read, any }, unknown }, mentioned };
  }

  /** Предупреждение об уже открытом чате: круг и открытая часть прежние. person — кому выдают доступ, null — меняют выбор. */
  async function noticeNow(client: pg.PoolClient, actor: JournalActor, row: Row, hide: HideAnswers, person: string | null, closing: Closing): Promise<OpeningNotice> {
    const tree = await loadTree(client, await loadAccess(client, actor.id));
    const was = await circleOf(client, tree, row.id, row.categoryIds, row.visibility);
    const circle: Circle = { ...was, people: person === null || was.people.includes(person) ? was.people : [...was.people, person] };
    const seenAfter = seenBy(about(row, false), await rolesOf(client), circle);
    const history: OpeningHistory = row.openFrom === null ? 'all' : 'new';
    return {
      visibility: row.visibility as 'public' | 'hidden',
      history,
      seenAfter,
      named: await peopleOf(client, circle.people),
      ...(await countOf(client, row.id, Number(row.openFrom ?? 1))),
      hide,
      ...closing,
      confirm: confirmOf(row.id, circle, history, hide, seenAfter.everyone),
    };
  }

  /** Выдать доступ к открытому чату, если новому человеку закрыто больше, чем читающим сейчас. Не больше — null: обычная выдача. */
  async function shareOpened(actor: JournalActor, chatId: string, personId: string, confirm: unknown): Promise<PersonalChatResult<void>> {
    return inTransaction(async (client): Promise<PersonalChatResult<void>> => {
      await lockAccess(client, 'use');
      const row = await rowOf(client, actor, chatId, true);
      if (row === null || shut(row) || row.authorId !== actor.id || personId === actor.id || (await peopleOf(client, [personId])).length === 0) return null;
      const readers = await readersOf(client, row.id);
      if (readers.includes(personId)) return null;
      const hide = row.hideAnswers ?? DEFAULT_HIDE;
      const border = Number(row.openFrom ?? 1);
      const [now, his] = await asOpened(client, row, row.visibility, personId, async () => [await closingOf(client, row.id, border, readers), await closingOf(client, row.id, border, [personId])] as const);
      if (his.answers.hidden[hide] <= now.answers.hidden[hide]) return null;
      const notice = await noticeNow(client, actor, row, hide, personId, his);
      if (confirm !== notice.confirm) return { ok: false, error: 'confirm-required', notice };
      if (!(await giveAccess(client, journal, actor, row, personId))) throw new Error('личный чат: человек пропал под замком');
      return { ok: true, value: undefined };
    });
  }

  /** seq следующего сообщения: строка чата под замком, новых сообщений за это время нет. */
  async function nextSeq(client: pg.PoolClient, chatId: string): Promise<number> {
    const r = await client.query<{ n: string }>('SELECT coalesce(max("seq"), 0) + 1 AS "n" FROM "chat_message" WHERE "chatId" = $1', [chatId]);
    return Number(r.rows[0]?.n ?? 1);
  }

  /** Поставить границу истории. Кто читает чат сейчас, сохраняет то, что уже видел: его граница не сдвигается (Т05.34). */
  async function setBorder(client: pg.PoolClient, row: Row, border: number): Promise<void> {
    if (border === 1) {
      await client.query('DELETE FROM "chat_earlier_reader" WHERE "chatId" = $1', [row.id]);
    } else if (border !== Number(row.openFrom ?? 1)) {
      await client.query(
        `INSERT INTO "chat_earlier_reader" ("chatId", "userId", "openFrom")
         SELECT c."id", u."id", ${historyFrom('c', 'u."id"')} FROM "chat" c JOIN "thing" t ON t."id" = c."id" CROSS JOIN "user" u
          WHERE c."id" = $1 AND u."id" <> c."ownerId" AND ${readsTranscript('c', 't', 'u."id"', isMasterSql('u."id"'))}
         ON CONFLICT DO NOTHING`,
        [row.id],
      );
    }
    await client.query('UPDATE "chat" SET "openFrom" = $2 WHERE "id" = $1', [row.id, border === 1 ? null : border]);
  }

  async function countOf(client: pg.PoolClient, chatId: string, border: number): Promise<{ messages: number; files: number; personalFiles: number }> {
    const r = await client.query<{ messages: number; files: number; personalFiles: number }>(
      `SELECT (SELECT count(*)::int FROM "chat_message" WHERE "chatId" = $1 AND "seq" >= $2 AND "role" IN ('person', 'agent')) AS "messages",
              count(*) FILTER (WHERE NOT t."personalOrigin" AND f."sealedKey" IS NULL)::int AS "files",
              count(*) FILTER (WHERE t."personalOrigin" OR f."sealedKey" IS NOT NULL)::int AS "personalFiles"
         FROM "file" f JOIN "thing" t ON t."id" = f."id"
        WHERE f."chatId" = $1 AND t."deletedAt" IS NULL AND f."state" <> 'quarantined'
          AND t."createdAt" > coalesce((SELECT m."createdAt" FROM "chat_message" m WHERE m."chatId" = $1 AND m."seq" < $2 ORDER BY m."seq" DESC LIMIT 1), '-infinity')`,
      [chatId, border],
    );
    return r.rows[0] as { messages: number; files: number; personalFiles: number };
  }

  async function open(actor: JournalActor, known: Row, visibility: 'public' | 'hidden', confirm: unknown, history: OpeningHistory | undefined, personId: string | null, hide: HideAnswers | undefined): Promise<PersonalChatResult<ChangedCircle>> {
    let row = known;
    for (let i = 0; i < 3; i += 1) {
      // Название открывается до транзакции. Без подтверждения оно не нужно: предупреждение видно и при запертом хранилище.
      const done = await openOnce(actor, row, typeof confirm === 'string' ? await titleOf(row) : null, visibility, confirm, history, personId, hide);
      if (done !== 'title-changed') return done;
      const again = await rowOf(pool, actor, row.id, false);
      if (again === null) return null;
      row = again;
    }
    throw new Error('личный чат: название меняют быстрее, чем он открывается');
  }

  async function close(actor: JournalActor, chatId: string): Promise<PersonalChatResult<ChangedCircle>> {
    return inTransaction(async (client): Promise<PersonalChatResult<ChangedCircle>> => {
      await lockAccess(client, 'use');
      const row = await rowOf(client, actor, chatId, true);
      if (row === null || row.personalOrigin) return null;
      if (row.authorId !== actor.id) return FORBIDDEN;
      const tree = await loadTree(client, await loadAccess(client, actor.id));
      const before = seenBy(about(row, false), await rolesOf(client), await circleOf(client, tree, row.id, row.categoryIds, row.visibility));
      const after = seenBy(about(row, true), [], null);
      const asked = await client.query<{ n: number }>('SELECT count(*)::int AS "n" FROM "thing_access" WHERE "thingId" = $1 AND "requestId" IS NOT NULL', [row.id]);
      await requests.dropRequested(client, actor, row.id);
      // Чат снова весь личный; откроют опять — выбирать заново.
      await setBorder(client, row, 1);
      await client.query('UPDATE "chat" SET "hideAnswers" = NULL, "sharedFrom" = NULL WHERE "id" = $1', [row.id]);
      // И раскрытые ответы: круг при следующем открытии другой, решают заново.
      await client.query('DELETE FROM "chat_answer_opened" WHERE "messageId" IN (SELECT "id" FROM "chat_message" WHERE "chatId" = $1)', [row.id]);
      // Название снова есть в базе только шифротекстом, и в запросах доступа к этому чату тоже.
      await client.query('UPDATE "access_request" SET "title" = $2 WHERE "thingId" = $1', [row.id, SEALED_CHAT_TITLE]);
      await client.query(`UPDATE "thing" SET "personalOrigin" = true, "visibility" = 'personal', "visibilityFrom" = NULL, "title" = $2 WHERE "id" = $1`, [row.id, SEALED_CHAT_TITLE]);
      await journal.record({
        action: 'chat.made-personal',
        person: { id: actor.id, label: actor.email },
        object: { type: 'thing', id: row.id },
        change: { visibility: { before: row.visibility, after: 'personal' }, accesses: { before: asked.rows[0]?.n ?? 0, after: 0 } },
      });
      return { ok: true, value: { change: changeOf(before, after), before, after } };
    });
  }

  return {
    async handles(actor, chatId, visibility, history) {
      if (!isUuid(actor.id) || !isUuid(chatId) || !isVisibility(visibility)) return false;
      const row = await rowOf(pool, actor, chatId, false);
      return row !== null && (visibility === 'personal' ? !row.personalOrigin : needsConfirm(row, visibility, history));
    },

    async setVisibility(actor, chatId, visibility, confirm, history, hide) {
      if (!isUuid(actor.id) || !isUuid(chatId) || !isVisibility(visibility)) return null;
      if (hide !== undefined && (!isHideAnswers(hide) || visibility === 'personal')) return BAD_HIDE;
      if (visibility === 'personal') return close(actor, chatId);
      const row = await rowOf(pool, actor, chatId, false);
      if (row === null || !needsConfirm(row, visibility, history)) return null;
      return row.authorId === actor.id ? open(actor, row, visibility, confirm, history, null, hide) : FORBIDDEN;
    },

    async share(actor, chatId, personId, confirm, hide) {
      if (!isUuid(actor.id) || !isUuid(chatId)) return null;
      const row = await rowOf(pool, actor, chatId, false);
      if (row === null) return null;
      if (!shut(row)) return hide !== undefined ? BAD_HIDE : row.authorId === actor.id && isUuid(personId) ? shareOpened(actor, row.id, personId.toLowerCase(), confirm) : null;
      if (row.authorId !== actor.id) return FORBIDDEN;
      if (hide !== undefined && !isHideAnswers(hide)) return BAD_HIDE;
      if (!isUuid(personId)) return { ok: false, error: 'bad-person' };
      const done = await open(actor, row, 'hidden', confirm, undefined, personId.toLowerCase(), hide);
      return done !== null && done.ok ? { ok: true, value: undefined } : done;
    },

    async setHide(actor, chatId, hide, confirm) {
      if (!isHideAnswers(hide)) return BAD_HIDE;
      if (!isUuid(actor.id) || !isUuid(chatId)) return null;
      return inTransaction(async (client): Promise<PersonalChatResult<void>> => {
        await lockAccess(client, 'use');
        const row = await rowOf(client, actor, chatId, true);
        if (row === null) return null;
        if (row.authorId !== actor.id) return FORBIDDEN;
        if (shut(row)) return BAD_HIDE;
        const was = row.hideAnswers ?? DEFAULT_HIDE;
        if (was === hide) return { ok: true, value: undefined };
        if (hide === 'read') {
          const closing = await closingOf(client, row.id, Number(row.openFrom ?? 1), await readersOf(client, row.id));
          const notice = await noticeNow(client, actor, row, hide, null, closing);
          if (confirm !== notice.confirm) return { ok: false, error: 'confirm-required', notice };
        }
        await client.query('UPDATE "chat" SET "hideAnswers" = $2 WHERE "id" = $1', [row.id, hide]);
        await journal.record({
          action: 'chat.shared',
          person: { id: actor.id, label: actor.email },
          object: { type: 'thing', id: row.id },
          change: { hide: { before: was, after: hide } },
        });
        return { ok: true, value: undefined };
      });
    },
  };
}
