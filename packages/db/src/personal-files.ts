// Личный файл: поделиться с подтверждением и вернуть «личное» (карточка 5.26; Т16.64, Т16.65, Т16.69, Т11.36; договор #395 8004369365, решения
// 8004516974 и 8004608887). Устроено как у личного чата (personal-chats.ts): содержимое не перешифровывается, ключ байтов остаётся
// закрытым ключом автора, меняется только то, кому сервер его расшифровывает. «Был личным и открыт» — file."sealedKey" есть, а
// thing."personalOrigin" снято. Имя на время доступа лежит в thing.title: иначе его не показать ни в списке, ни в журнале.
// Чат, где файл лежит, и ответы по нему от этого никому не открываются (files.ts, answer-sources.ts).
import { createHash } from 'node:crypto';
import type pg from 'pg';
import { createAccessRequests } from './access-requests.js';
import { loadAccess, loadTree, lockAccess } from './access.js';
import { changeOf, circleOf, rolesOf, seenBy, type ChangedCircle, type Circle, type PersonRef, type Seen } from './circle.js';
import { SEALED_FILE_NAME } from './files.js';
import { isUuid, type Journal, type JournalActor } from './journal.js';
import { openSealedNames, type PersonalKeys } from './personal-key.js';
import { giveAccess, opens, type ThingKind, type ThingVisibility } from './things.js';
import { typeOfFile } from './types.js';

/** Что человек должен увидеть до подтверждения. */
export interface FileOpeningNotice {
  /** hidden — делятся с человеком; public — файл отмечают «публичным» (Т16.69). */
  readonly visibility: 'hidden' | 'public';
  /** Название увидят все и смогут попросить доступ; содержимое «публичное» не открывает (Т16.38, Т16.39). */
  readonly titleForAll: boolean;
  readonly seenAfter: Seen;
  /** Кому файл откроется поимённо: и названный сейчас, и те, кому автор выдавал доступ раньше. */
  readonly named: readonly PersonRef[];
  /** Строка подтверждения: относится только к этому файлу и этому кругу. */
  readonly confirm: string;
}

export type PersonalFileFailure =
  | { readonly ok: false; readonly error: 'forbidden' | 'bad-person' | 'origin-unanswered' }
  | { readonly ok: false; readonly error: 'confirm-required'; readonly notice: FileOpeningNotice };
/** null — это не дело личного файла: вещь другая, файл уже открыт или человек его не видит. Отвечает обычная правка вещи. */
export type PersonalFileResult<T> = { readonly ok: true; readonly value: T } | PersonalFileFailure | null;

export interface PersonalFiles {
  /** Сменить видимость на эту — дело личного файла, а не обычной правки: такой запрос идёт в setVisibility и один. */
  handles(actor: JournalActor, fileId: string, visibility: unknown): Promise<boolean>;
  /**
   * Поделиться личным файлом: он становится «скрытым», доступ выдаётся той же транзакцией. Только автор и только со строкой
   * подтверждения из отказа confirm-required. Уже открытым делятся обычным путём.
   */
  share(actor: JournalActor, fileId: string, personId: string, confirm: unknown): Promise<PersonalFileResult<void>>;
  /**
   * Дать доступ по запросу к личному файлу, у которого открыто только название: то же «поделиться» с тем же подтверждением (Т11.34, Т16.69).
   * null — запрос не к такому файлу, уже решён или отвечает не автор: это дело access-requests.ts.
   */
  grant(actor: JournalActor, requestId: string, confirm: unknown): Promise<PersonalFileResult<void>>;
  /**
   * Сменить видимость; только автор. «Личное» возвращается файлу, которым поделились, без подтверждения. «Публичное» — и такому, и
   * ещё личному, только со строкой подтверждения: название увидят все. Личный при этом остаётся личным: содержимое — только автору (Т16.69).
   */
  setVisibility(actor: JournalActor, fileId: string, visibility: unknown, confirm: unknown): Promise<PersonalFileResult<ChangedCircle>>;
}

interface Row {
  readonly id: string;
  readonly kind: ThingKind;
  readonly title: string;
  readonly authorId: string;
  readonly authorEmail: string;
  readonly visibility: ThingVisibility;
  readonly personalOrigin: boolean;
  /** Отмечен «публичным», но им ещё не делились: название открыто всем, содержимое — только автору, не Мастеру. */
  readonly titleOpen: boolean;
  readonly nameSealed: Buffer;
  readonly mime: string;
  readonly asking: boolean;
  readonly categoryIds: string[];
  readonly open: boolean;
}

const FORBIDDEN = { ok: false, error: 'forbidden' } as const;
const BAD_PERSON = { ok: false, error: 'bad-person' } as const;

/** Подтверждение относится к тому, что человек видел: к файлу и кругу людей и ролей. */
const confirmOf = (id: string, c: Circle): string =>
  createHash('sha256')
    .update(JSON.stringify(['file', id, c.visibility, [...c.roles].sort(), [...c.people].sort()]))
    .digest('base64url');

export function createPersonalFiles(pool: pg.Pool, journal: Journal, keys?: PersonalKeys): PersonalFiles {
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

  /** Файл, рождённый личным, если человек его открывает. */
  async function rowOf(q: pg.Pool | pg.PoolClient, actor: JournalActor, fileId: string, lock: boolean): Promise<Row | null> {
    const master = (await loadAccess(q, actor.id)).master;
    const r = await q.query<Row>(
      `SELECT t."id", t."kind", t."title", t."authorId", u."email" AS "authorEmail", t."visibility", t."personalOrigin", t."titleOpen", f."nameSealed", f."mime",
              (f."originAnswer" = 'ask') IS TRUE AS "asking",
              ARRAY(SELECT tc."categoryId"::text FROM "thing_category" tc WHERE tc."thingId" = t."id" ORDER BY tc."categoryId") AS "categoryIds",
              ${opens('t', '$2', '$3')} AS "open"
         FROM "file" f JOIN "thing" t ON t."id" = f."id" JOIN "user" u ON u."id" = t."authorId"
        WHERE f."id" = $1 AND f."sealedKey" IS NOT NULL${lock ? ' FOR UPDATE OF t, f' : ''}`,
      [fileId, actor.id, master],
    );
    return r.rows[0]?.open === true ? r.rows[0] : null;
  }

  /** Закрыт ли файл сейчас. «Личное» от своей категории открывает его Мастеру, но выход из него — тоже через предупреждение. */
  const shut = (row: Row): boolean => row.personalOrigin || row.visibility === 'personal';

  /** Уже «публичный»: менять нечего. */
  const already = (row: Row): boolean => (!row.personalOrigin || row.titleOpen) && row.visibility === 'public';

  const about = (row: Row, personalOrigin: boolean, titleOpen = false) => ({ ...row, personalOrigin, titleOpen, checking: false, bornPersonal: true });

  async function nameOf(row: Row): Promise<string> {
    if (!row.personalOrigin || row.titleOpen) return row.title;
    const name = (await openSealedNames(keys, row.authorId, [{ id: row.id, sealed: row.nameSealed }])).get(row.id);
    if (name === undefined) throw new Error('личный файл: имя не открылось');
    return name;
  }

  const peopleOf = async (client: pg.PoolClient, ids: readonly string[]): Promise<PersonRef[]> =>
    (await client.query<PersonRef>('SELECT "id", "email" FROM "user" WHERE "id" = ANY($1::uuid[]) ORDER BY "email", "id"', [ids])).rows;

  const noticeOf = (row: Row, circle: Circle, seenAfter: Seen, named: readonly PersonRef[]): FileOpeningNotice => ({
    visibility: circle.visibility as 'hidden' | 'public',
    titleForAll: seenAfter.title,
    seenAfter,
    named,
    confirm: confirmOf(row.id, circle),
  });

  async function openOnce(actor: JournalActor, known: Row, name: string | null, personId: string, confirm: unknown): Promise<PersonalFileResult<void> | 'name-changed'> {
    return inTransaction(async (client): Promise<PersonalFileResult<void> | 'name-changed'> => {
      await lockAccess(client, 'use');
      const row = await rowOf(client, actor, known.id, true);
      // Пока готовились, файл открыли: решает обычная выдача доступа.
      if (row === null || !shut(row)) return null;
      const tree = await loadTree(client, await loadAccess(client, actor.id));
      // Название уже открыто всем — таким и остаётся.
      const visibility = row.titleOpen ? 'public' : 'hidden';
      const was = await circleOf(client, tree, row.id, row.categoryIds, visibility);
      const circle: Circle = was.people.includes(personId) ? was : { ...was, people: [...was.people, personId] };
      const seenAfter = seenBy(about(row, false), await rolesOf(client), circle);
      const named = await peopleOf(client, circle.people);
      if (!named.some((p) => p.id === personId)) return BAD_PERSON;
      const notice = noticeOf(row, circle, seenAfter, named);
      if (name === null || confirm !== notice.confirm) return { ok: false, error: 'confirm-required', notice };
      if (!row.nameSealed.equals(known.nameSealed)) return 'name-changed';
      const { type, subtype } = await typeOfFile(client, row.mime, name);
      await client.query(
        `UPDATE "thing" SET "personalOrigin" = false, "titleOpen" = false, "visibility" = $5, "visibilityFrom" = NULL, "title" = $2, "type" = $3, "subtype" = $4 WHERE "id" = $1`,
        [row.id, name, type, subtype, visibility],
      );
      await journal.record({
        action: 'file.shared',
        person: { id: actor.id, label: actor.email },
        object: { type: 'thing', id: row.id },
        change: { visibility: { before: row.titleOpen ? 'public' : 'personal', after: visibility } },
      });
      if (!(await giveAccess(client, journal, actor, { id: row.id, kind: row.kind, title: name }, personId))) throw new Error('личный файл: человек пропал под замком');
      return { ok: true, value: undefined };
    });
  }

  async function close(actor: JournalActor, fileId: string): Promise<PersonalFileResult<ChangedCircle>> {
    return inTransaction(async (client): Promise<PersonalFileResult<ChangedCircle>> => {
      await lockAccess(client, 'use');
      const row = await rowOf(client, actor, fileId, true);
      if (row === null || (row.personalOrigin && !row.titleOpen)) return null;
      if (row.authorId !== actor.id) return FORBIDDEN;
      const tree = await loadTree(client, await loadAccess(client, actor.id));
      const before = seenBy(about(row, row.personalOrigin, row.titleOpen), await rolesOf(client), await circleOf(client, tree, row.id, row.categoryIds, row.visibility));
      const after = seenBy(about(row, true), [], null);
      const asked = await client.query<{ n: number }>('SELECT count(*)::int AS "n" FROM "thing_access" WHERE "thingId" = $1 AND "requestId" IS NOT NULL', [row.id]);
      // Выданное по запросу снимается (Т11.36), выданное поимённо спит до следующего подтверждения.
      await requests.dropRequested(client, actor, row.id);
      // Имя снова есть в базе только шифротекстом, и в запросах доступа к этому файлу тоже.
      await client.query('UPDATE "access_request" SET "title" = $2 WHERE "thingId" = $1', [row.id, SEALED_FILE_NAME]);
      await client.query(
        `UPDATE "thing" SET "personalOrigin" = true, "titleOpen" = false, "visibility" = 'personal', "visibilityFrom" = NULL, "title" = $2, "subtype" = NULL WHERE "id" = $1`,
        [row.id, SEALED_FILE_NAME],
      );
      await journal.record({
        action: 'file.made-personal',
        person: { id: actor.id, label: actor.email },
        object: { type: 'thing', id: row.id },
        change: { visibility: { before: row.visibility, after: 'personal' }, accesses: { before: asked.rows[0]?.n ?? 0, after: 0 } },
      });
      return { ok: true, value: { change: changeOf(before, after), before, after } };
    });
  }

  /**
   * Отметить файл «публичным»: название видят все, содержимое — те же, что и раньше. Личный остаётся личным, открывается только его имя
   * (titleOpen): ни Мастеру, ни роли, ни тем, кому доступ давали раньше, содержимое от этого не открыто. Имя расшифровано заранее (name).
   */
  async function publishOnce(actor: JournalActor, known: Row, name: string | null, confirm: unknown): Promise<PersonalFileResult<ChangedCircle> | 'name-changed'> {
    return inTransaction(async (client): Promise<PersonalFileResult<ChangedCircle> | 'name-changed'> => {
      await lockAccess(client, 'use');
      const row = await rowOf(client, actor, known.id, true);
      if (row === null || already(row)) return null;
      // Пока открывали имя, файл переименовали, открыли или закрыли: решается заново.
      if (row.personalOrigin !== known.personalOrigin || !row.nameSealed.equals(known.nameSealed)) return 'name-changed';
      const closed = row.personalOrigin;
      const tree = await loadTree(client, await loadAccess(client, actor.id));
      const roles = await rolesOf(client);
      const before = seenBy(about(row, closed), roles, await circleOf(client, tree, row.id, row.categoryIds, row.visibility));
      const circle: Circle = closed ? { categoryIds: row.categoryIds, visibility: 'public', roles: [], people: [] } : await circleOf(client, tree, row.id, row.categoryIds, 'public');
      const after = seenBy(about(row, closed, closed), roles, circle);
      const notice = noticeOf(row, circle, after, await peopleOf(client, circle.people));
      if (name === null || confirm !== notice.confirm) return { ok: false, error: 'confirm-required', notice };
      const { type, subtype } = await typeOfFile(client, row.mime, name);
      await client.query(
        closed
          ? `UPDATE "thing" SET "titleOpen" = true, "visibility" = 'public', "visibilityFrom" = NULL, "title" = $2, "type" = $3, "subtype" = $4 WHERE "id" = $1`
          : `UPDATE "thing" SET "visibility" = 'public', "visibilityFrom" = NULL WHERE "id" = $1`,
        closed ? [row.id, name, type, subtype] : [row.id],
      );
      await journal.record({
        action: 'file.shared',
        person: { id: actor.id, label: actor.email },
        object: { type: 'thing', id: row.id },
        change: { visibility: { before: shut(row) ? 'personal' : row.visibility, after: 'public' } },
      });
      return { ok: true, value: { change: changeOf(before, after), before, after } };
    });
  }

  async function makePublic(actor: JournalActor, fileId: string, confirm: unknown): Promise<PersonalFileResult<ChangedCircle>> {
    for (let i = 0; i < 3; i += 1) {
      const row = await rowOf(pool, actor, fileId, false);
      if (row === null || already(row)) return null;
      if (row.authorId !== actor.id) return FORBIDDEN;
      if (row.personalOrigin && row.asking) return { ok: false, error: 'origin-unanswered' };
      const done = await publishOnce(actor, row, typeof confirm === 'string' ? await nameOf(row) : null, confirm);
      if (done !== 'name-changed') return done;
    }
    throw new Error('личный файл: имя меняют быстрее, чем он открывается');
  }

  async function share(actor: JournalActor, fileId: string, personId: string, confirm: unknown): Promise<PersonalFileResult<void>> {
    if (!isUuid(actor.id) || !isUuid(fileId)) return null;
    for (let i = 0; i < 3; i += 1) {
      const row = await rowOf(pool, actor, fileId, false);
      if (row === null || !shut(row)) return null;
      if (row.authorId !== actor.id) return FORBIDDEN;
      // Сначала ответ «личное или рабочее» (Т16.52): «рабочее» — другой путь, и он без возврата.
      if (row.asking) return { ok: false, error: 'origin-unanswered' };
      if (!isUuid(personId) || personId.toLowerCase() === actor.id.toLowerCase()) return BAD_PERSON;
      // Имя открывается до транзакции. Без подтверждения оно не нужно: предупреждение видно и при запертом хранилище.
      const done = await openOnce(actor, row, typeof confirm === 'string' ? await nameOf(row) : null, personId.toLowerCase(), confirm);
      if (done !== 'name-changed') return done;
    }
    throw new Error('личный файл: имя меняют быстрее, чем он открывается');
  }

  return {
    async handles(actor, fileId, visibility) {
      if (!isUuid(actor.id) || !isUuid(fileId) || (visibility !== 'personal' && visibility !== 'public')) return false;
      const row = await rowOf(pool, actor, fileId, false);
      return row !== null && (visibility === 'personal' ? !row.personalOrigin || row.titleOpen : !already(row));
    },

    share,

    async grant(actor, requestId, confirm) {
      if (!isUuid(actor.id) || !isUuid(requestId)) return null;
      const r = await pool.query<{ fileId: string; personId: string }>(
        `SELECT r."thingId" AS "fileId", r."requesterId" AS "personId" FROM "access_request" r JOIN "thing" t ON t."id" = r."thingId"
          WHERE r."id" = $1 AND r."state" = 'open' AND t."personalOrigin" AND t."titleOpen" AND t."authorId" = $2 AND t."deletedAt" IS NULL`,
        [requestId, actor.id],
      );
      const asked = r.rows[0];
      return asked === undefined ? null : share(actor, asked.fileId, asked.personId, confirm);
    },

    async setVisibility(actor, fileId, visibility, confirm) {
      if (!isUuid(actor.id) || !isUuid(fileId)) return null;
      return visibility === 'personal' ? close(actor, fileId) : visibility === 'public' ? makePublic(actor, fileId, confirm) : null;
    },
  };
}
