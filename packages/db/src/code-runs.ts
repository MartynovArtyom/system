// Агент считает кодом (карточка 6.67, #385; Т16.61–Т16.66; договор 8003142945). Здесь записи: запуск, его итог, код с
// выводом под ответом и готовые файлы. Сам запуск и байты — у сервера. Права на исходные файлы проверяет memory.ts.
// Порядок: journal «code.started» → запуск → всё об итоге одной транзакцией. Не записалось начало — запуска нет.
import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { personalFileFrom } from './answer-sources.js';
import { cleanFileName, FILE_FORMAT_VERSION, FILE_LIMITS, SEALED_FILE_NAME, SPACE_LOCK, usedBytes } from './files.js';
import { isUuid, type FieldChange, type Journal, type JournalActor } from './journal.js';
import type { MemoryReader } from './memory.js';
import { KeysUnavailableError, type PersonalKeys } from './personal-key.js';
import { fileTypeOf, typeOfFile } from './types.js';

/** Чем кончился запуск, о котором скажет экран: слова sandbox.ts. */
export const CODE_RUN_STATUSES = ['ok', 'error', 'time', 'memory', 'output', 'input', 'failed', 'busy', 'unavailable'] as const;
export type CodeRunStatus = (typeof CODE_RUN_STATUSES)[number];

/**
 * С какой видимостью рождается готовый файл (решение 8009314062): открывают его автор, Мастер и те, кто видит ответ; дальше —
 * обычные правила вещи.
 */
const BORN = 'hidden';

/** Место для готового файла: байты пишет сервер, у личного — ключом key. */
export interface MadeFile {
  readonly id: string;
  readonly name: string;
  readonly key: Buffer | null;
  readonly sealedKey: Buffer | null;
  readonly nameSealed: Buffer | null;
}

export interface CodeRunBody {
  readonly code: string;
  readonly output: string;
  /** Показано начало вывода. */
  readonly outputCut: boolean;
}

export type CodeRunEnd =
  | { readonly status: Exclude<CodeRunStatus, 'ok'> | 'stopped'; readonly ms: number }
  | ({ readonly status: 'ok'; readonly ms: number; readonly files: readonly (MadeFile & { readonly sizeBytes: number; readonly mime: string })[] } & CodeRunBody);

export interface CodeRuns {
  /**
   * Запуск по файлам fileIds для своего идущего ответа: запись в журнал и строка «идёт» вместо прежнего запуска. personal — итог
   * личный: виден только запустившему. null — ответ не его.
   */
  begin(reader: MemoryReader, fileIds: readonly string[]): Promise<{ readonly personal: boolean } | null>;
  /** Места для готовых файлов; у личного — ключ и закрытое имя. */
  places(actor: JournalActor, personal: boolean, names: readonly string[]): Promise<MadeFile[]>;
  /** Итог начатого запуска: строка, готовые файлы на проверке и журнал — вместе. no-space — места нет, ничего не записано. */
  finish(reader: MemoryReader, end: CodeRunEnd): Promise<'ok' | 'no-space'>;
  /** Чем кончились запуски этих ответов — для того, кому сами ответы открыты (это проверил вызвавший). О личном узнаёт только владелец чата. */
  statuses(viewerId: string, answerIds: readonly string[]): Promise<ReadonlyMap<string, CodeRunStatus>>;
  /** Код и вывод удавшегося запуска; права — как у statuses. */
  get(viewerId: string, answerId: string): Promise<CodeRunBody | null>;
}

export function createCodeRuns(pool: pg.Pool, journal: Journal, keys?: PersonalKeys): CodeRuns {
  function vault(): PersonalKeys {
    if (!keys) throw new KeysUnavailableError('не подключено');
    return keys;
  }
  const seal = async (ownerId: string, bytes: Uint8Array): Promise<Buffer> => Buffer.from(await vault().encryptPersonal(ownerId, new Uint8Array(bytes)));
  const sealJson = (ownerId: string, value: unknown): Promise<Buffer> => seal(ownerId, Buffer.from(JSON.stringify(value), 'utf8'));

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

  /** Свой ответ и его чат. sealed — содержимое чата закрыто ключом владельца, personal — чат закрыт от всех. */
  async function ownAnswer(q: pg.Pool | pg.PoolClient, reader: MemoryReader): Promise<{ sealed: boolean; personal: boolean } | null> {
    const { actor, chatId = '', messageId = '' } = reader;
    if (![actor.id, chatId, messageId].every((x) => typeof x === 'string' && isUuid(x))) return null;
    const r = await q.query<{ sealed: boolean; personal: boolean }>(
      `SELECT c."personal" AS "sealed", t."personalOrigin" AS "personal" FROM "chat_message" m JOIN "chat" c ON c."id" = m."chatId" JOIN "thing" t ON t."id" = c."id"
        WHERE m."id" = $1 AND m."role" = 'agent' AND c."id" = $2 AND c."ownerId" = $3 AND t."deletedAt" IS NULL`,
      [messageId, chatId, actor.id],
    );
    return r.rows[0] ?? null;
  }

  /**
   * Личный ли итог (Т16.65). Хоть один исходный файл личный — да. В личном чате ещё и тогда, когда исходных файлов нет или модель уже
   * читала личное: числа в код могли попасть из переписки, а неличный файл открыл бы Мастер.
   */
  async function isPersonal(client: pg.PoolClient, chatId: string, chatPersonal: boolean, fileIds: readonly string[]): Promise<boolean> {
    const r = await client.query<{ files: boolean | null; chats: boolean }>(
      `SELECT (SELECT bool_or(t."personalOrigin") FROM "thing" t WHERE t."id" = ANY($1::uuid[])) AS "files",
              EXISTS (SELECT 1 FROM "chat_source" s JOIN "thing" t ON t."id" = s."sourceId" WHERE s."chatId" = $2 AND s."kind" = 'chat' AND s."via" = 'read' AND t."personalOrigin") AS "chats"`,
      [fileIds, chatId],
    );
    if (r.rows[0]?.files === true) return true;
    return chatPersonal && (fileIds.length === 0 || r.rows[0]?.chats === true || (await personalFileFrom(client, chatId)) !== null);
  }

  const record = (action: 'code.started' | 'code.finished', { actor, agentId, chatId = '', messageId = '' }: MemoryReader, change: Readonly<Record<string, FieldChange>>) =>
    // Ни кода, ни вывода, ни имён файлов (Т16.66): журнал читает Мастер, а файлы бывают личные.
    journal.record({ action, person: { id: actor.id, label: actor.email }, via: { kind: 'agent', id: agentId }, object: { type: 'thing', id: chatId }, change, place: { chatId, messageId } });

  return {
    async begin(reader, fileIds) {
      return inTransaction(async (client) => {
        const own = await ownAnswer(client, reader);
        if (own === null) return null;
        // Личное, прочитанное прежним запуском этого ответа, модель уже знает: личным остаётся и этот.
        const personal = await isPersonal(client, reader.chatId as string, own.personal, fileIds);
        const r = await client.query<{ personal: boolean }>(
          `INSERT INTO "chat_code_run" ("messageId", "personal") VALUES ($1, $2)
           ON CONFLICT ("messageId") DO UPDATE SET "status" = NULL, "personal" = "chat_code_run"."personal" OR excluded."personal", "body" = NULL, "sealed" = NULL
           RETURNING "personal"`,
          [reader.messageId, personal],
        );
        await record('code.started', reader, { 'source-files': { after: [...fileIds] } });
        return { personal: r.rows[0]?.personal === true };
      });
    },

    async places(actor, personal, names) {
      const out: MadeFile[] = [];
      for (const raw of names) {
        const name = cleanFileName(raw) ?? 'file';
        const key = personal ? randomBytes(32) : null;
        out.push({ id: randomUUID(), name, key, sealedKey: key && (await seal(actor.id, key)), nameSealed: key && (await sealJson(actor.id, name)) });
      }
      return out;
    },

    async finish(reader, end) {
      const { actor, messageId, chatId } = reader;
      const before = await ownAnswer(pool, reader);
      if (before === null) throw new Error('код: ответа больше нет');
      const files = end.status === 'ok' ? end.files : [];
      const body = end.status === 'ok' ? { code: end.code, output: end.output, outputCut: end.outputCut } : null;
      // Шифр — до транзакции: хранилище заперто — ничего не записано.
      const sealed = body !== null && before.sealed ? await sealJson(actor.id, body) : null;
      return inTransaction(async (client) => {
        if (files.length > 0) {
          await client.query('SELECT pg_advisory_xact_lock($1)', [SPACE_LOCK]);
          if ((await usedBytes(client)) + files.reduce((n, f) => n + f.sizeBytes, 0) > FILE_LIMITS.totalMax) return 'no-space';
        }
        for (const f of files) {
          const personal = f.sealedKey !== null;
          // У личного подтип в базу не пишется: он назвал бы содержимое (как у загруженного, files.ts).
          const { type, subtype } = personal ? { type: fileTypeOf(f.mime, f.name), subtype: null } : await typeOfFile(client, f.mime, f.name);
          await client.query(
            `INSERT INTO "thing" ("id", "kind", "title", "authorId", "type", "subtype", "visibility", "personalOrigin") VALUES ($1, 'file', $2, $3, $4, $5, $6, $7)`,
            [f.id, personal ? SEALED_FILE_NAME : f.name, actor.id, type, subtype, BORN, personal],
          );
          await client.query(
            `INSERT INTO "file" ("id", "chatId", "answerId", "source", "sizeBytes", "mime", "sealedKey", "nameSealed", "formatVersion", "typedAt") VALUES ($1, $2, $3, 'agent', $4, $5, $6, $7, $8, now())`,
            [f.id, chatId, messageId, f.sizeBytes, f.mime, f.sealedKey, f.nameSealed, FILE_FORMAT_VERSION],
          );
        }
        const r = await client.query('UPDATE "chat_code_run" SET "status" = $2, "body" = $3::jsonb, "sealed" = $4 WHERE "messageId" = $1', [
          messageId,
          end.status === 'stopped' ? null : end.status,
          body === null || sealed !== null ? null : JSON.stringify(body),
          sealed,
        ]);
        if (r.rowCount !== 1) throw new Error('код: запуск не был начат');
        await record('code.finished', reader, {
          result: { after: `code-${end.status}` },
          'duration-ms': { after: end.ms },
          ...(files.length > 0 ? { 'made-files': { after: files.map((f) => f.id) } } : {}),
        });
        return 'ok';
      });
    },

    async statuses(viewerId, answerIds) {
      const ids = answerIds.filter(isUuid);
      if (ids.length === 0 || !isUuid(viewerId)) return new Map();
      const r = await pool.query<{ id: string; status: CodeRunStatus }>(
        `SELECT r."messageId" AS "id", r."status" FROM "chat_code_run" r JOIN "chat_message" m ON m."id" = r."messageId" JOIN "chat" c ON c."id" = m."chatId"
          WHERE r."messageId" = ANY($1::uuid[]) AND r."status" IS NOT NULL AND (NOT r."personal" OR c."ownerId" = $2)`,
        [ids, viewerId],
      );
      return new Map(r.rows.map((x) => [x.id, x.status]));
    },

    async get(viewerId, answerId) {
      if (!isUuid(viewerId) || !isUuid(answerId)) return null;
      const r = await pool.query<{ ownerId: string; body: CodeRunBody | null; sealed: Buffer | null }>(
        `SELECT c."ownerId", r."body", r."sealed" FROM "chat_code_run" r JOIN "chat_message" m ON m."id" = r."messageId" JOIN "chat" c ON c."id" = m."chatId"
          WHERE r."messageId" = $1 AND r."status" = 'ok' AND (NOT r."personal" OR c."ownerId" = $2)`,
        [answerId, viewerId],
      );
      const row = r.rows[0];
      if (row === undefined) return null;
      if (row.sealed === null) return row.body;
      return JSON.parse(Buffer.from(await vault().decryptPersonal(row.ownerId, new Uint8Array(row.sealed))).toString('utf8')) as CodeRunBody;
    },
  };
}
