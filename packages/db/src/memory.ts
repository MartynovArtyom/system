// Память чата (карточка 3.13; Т05.06, Т05.26, Т07.01–Т07.04, Т07.06, Т07.11; договор #222 7926545440, правки 7926566815).
// Пересказ старой части чата (chat_summary), кандидаты в индекс памяти и полная запись для инструмента get_record.
// Права — по правилу вещей (things.ts, opens) на каждом обращении; невидимое, чужое и несуществующее неотличимы.
// Пересказ личного чата — шифротекст ключом владельца; при запертом хранилище он молча не попадает ни в индекс,
// ни в ответ инструмента (правка 3), ответ в чате идёт.
import type pg from 'pg';
import { isUuid, type Journal, type JournalActor } from './journal.js';
import { KeysUnavailableError, openSealedNames, vaultShut, type PersonalKeys } from './personal-key.js';
import type { ModelProvider, Responder } from './chats.js';
import { opens } from './things.js';

export const MEMORY_FORMAT_VERSION = 1;

/** Пределы памяти (выбор разработчика, названы в договоре). */
export const MEMORY_LIMITS = {
  /** Знаков в пересказе. */
  summaryMax: 8_000,
  /** Знаков в ответе инструмента get_record. */
  recordMax: 20_000,
  /** Вещей-кандидатов в индекс за один запрос (новые первыми). */
  thingCandidates: 500,
  /** Пересказов своих чатов-кандидатов за один запрос (по последнему сообщению). */
  chatCandidates: 100,
  /** Знаков в строке-описании кандидата. */
  lineMax: 120,
} as const;

/** Ссылка на запись памяти: вещь 2.1 или пересказ чата. */
export type MemoryRef = `thing:${string}` | `chat:${string}`;

export function parseMemoryRef(v: unknown): { kind: 'thing' | 'chat'; id: string } | null {
  if (typeof v !== 'string') return null;
  const m = /^(thing|chat):([0-9a-f-]{36})$/i.exec(v.trim());
  if (!m || !isUuid(m[2] as string)) return null;
  return { kind: (m[1] as string).toLowerCase() as 'thing' | 'chat', id: (m[2] as string).toLowerCase() };
}

export interface ChatSummary {
  readonly chatId: string;
  readonly uptoSeq: number;
  readonly text: string;
  readonly responder: Responder;
  readonly updatedAt: string;
}

export interface IndexCandidate {
  readonly ref: MemoryRef;
  readonly title: string;
  /** Одна строка описания (до MEMORY_LIMITS.lineMax знаков). */
  readonly line: string;
  /** Когда запись появилась или обновилась (для равенства в правиле отбора: новее первой). */
  readonly at: string;
}

export interface MemoryRecord {
  readonly ref: MemoryRef;
  readonly title: string;
  readonly text: string;
}

export type MemoryError = 'not-found' | 'forbidden' | 'bad-summary';
export type MemoryResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: MemoryError };

/** Кто читает запись через инструмент: человек чата и агент, от чьего имени идёт вызов (для журнала). */
export interface MemoryReader {
  readonly actor: JournalActor;
  readonly agentId: string;
  /** Чат, из которого идёт вызов: личное отдаётся только в личный чат его владельца (Т05.26). Нет — как неличный. Он же — место записи журнала (3.16, Т13.05). */
  readonly chatId?: string;
  /** Сообщение агента, в ответе которого вызван инструмент: место записи журнала (3.16, Т13.05). */
  readonly messageId?: string;
}

export interface Memory {
  /** Пересказ чата, если человек открывает чат; пересказа нет — null. Запертое хранилище личного — как у чатов (3.1). */
  getSummary(actor: JournalActor, chatId: string): Promise<MemoryResult<ChatSummary | null>>;
  /** Записать пересказ, заменив прежний (Т07.09). Только владелец чата; uptoSeq не назад. */
  putSummary(actor: JournalActor, chatId: string, input: { uptoSeq: number; text: string; responder: Responder }): Promise<MemoryResult<ChatSummary>>;
  /**
   * Кандидаты в индекс памяти: вещи, которые человек открывает, и пересказы его других чатов. exceptChatId — текущий
   * чат: сам он не кандидат; если это не личный чат человека (или он не задан) — без личного (Т05.26).
   */
  indexCandidates(actor: JournalActor, options?: { exceptChatId?: string }): Promise<IndexCandidate[]>;
  /** Полная запись для инструмента get_record; права на каждом вызове, запись в журнал memory.read. Нет — null. */
  readRecord(reader: MemoryReader, ref: string): Promise<MemoryRecord | null>;
  /**
   * Файл для инструментов чтения (5.4, Т16.12): права и журнал memory.read — как у readRecord, ref записи — file:<id>. Нет,
   * чужой, удалён, не прошёл проверку, личный не в личном чате автора, хранилище заперто — null. Байты читает сервер.
   */
  openFile(reader: MemoryReader, id: string): Promise<ReadableFile | null>;
}

/** Что нужно серверу, чтобы прочитать байты файла; key — у личного. */
export interface ReadableFile {
  readonly file: { readonly id: string; readonly mime: string; readonly sizeBytes: number };
  readonly key: Buffer | null;
}

interface SummaryRow {
  chatId: string;
  ownerId: string;
  personal: boolean;
  uptoSeq: number;
  sealed: Buffer | null;
  text: string | null;
  connectionId: string | null;
  provider: ModelProvider | null;
  model: string | null;
  updatedAt: Date;
}

/** Убрать управляющие символы и лишние пробелы; не длиннее max знаков. */
function oneLine(v: string, max: number): string {
  const flat = [...v].map((c) => (c.charCodeAt(0) < 0x20 || c === '\u007f' ? ' ' : c)).join('').replace(/\s+/g, ' ').trim();
  const chars = [...flat];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : flat;
}

function cleanSummary(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.replace(/\r\n?/g, '\n').trim();
  if (t === '' || [...t].length > MEMORY_LIMITS.summaryMax) return null;
  return t;
}

export function createMemory(pool: pg.Pool, journal: Journal, keys?: PersonalKeys): Memory {
  const person = (actor: JournalActor) => ({ id: actor.id, label: actor.email });

  function vault(): PersonalKeys {
    if (!keys) throw new KeysUnavailableError('не подключено');
    return keys;
  }

  async function seal(ownerId: string, value: unknown): Promise<Buffer> {
    return Buffer.from(await vault().encryptPersonal(ownerId, new Uint8Array(Buffer.from(JSON.stringify(value), 'utf8'))));
  }

  async function unsealMany(ownerId: string, items: readonly Buffer[]): Promise<unknown[]> {
    if (items.length === 0) return [];
    const plain = await vault().decryptPersonalMany(ownerId, items.map((b) => new Uint8Array(b)));
    return plain.map((p) => JSON.parse(Buffer.from(p).toString('utf8')) as unknown);
  }

  /** Имена личных файлов владельца среди вещей; хранилище недоступно — пусто. */
  async function fileNames(ownerId: string, rows: readonly { id: string; nameSealed: Buffer | null }[]): Promise<Map<string, string>> {
    try {
      return await openSealedNames(keys, ownerId, rows.flatMap((r) => (r.nameSealed !== null ? [{ id: r.id, sealed: r.nameSealed }] : [])));
    } catch (err) {
      if (!vaultShut(err)) throw err;
      return new Map();
    }
  }

  async function isMaster(q: pg.Pool | pg.PoolClient, personId: string): Promise<boolean> {
    const r = await q.query<{ masterUserId: string }>('SELECT "masterUserId" FROM "installation"');
    return r.rows[0]?.masterUserId === personId;
  }

  /** Чат, если человек его открывает; иначе null. */
  async function openChat(
    q: pg.Pool | pg.PoolClient,
    actor: JournalActor,
    chatId: string,
    lock = false,
  ): Promise<{ id: string; ownerId: string; personal: boolean; plainTitle: string; titleSealed: Buffer | null } | null> {
    if (!isUuid(chatId) || !isUuid(actor.id)) return null;
    const master = await isMaster(q, actor.id);
    const r = await q.query<{ id: string; ownerId: string; personal: boolean; plainTitle: string; titleSealed: Buffer | null }>(
      `SELECT c."id", c."ownerId", c."personal", t."title" AS "plainTitle", c."titleSealed"
         FROM "chat" c JOIN "thing" t ON t."id" = c."id"
        WHERE c."id" = $1 AND ${opens('t', '$2', '$3')}${lock ? ' FOR UPDATE OF c' : ''}`,
      [chatId, actor.id, master],
    );
    return r.rows[0] ?? null;
  }

  async function summaryRow(q: pg.Pool | pg.PoolClient, chatId: string): Promise<SummaryRow | null> {
    const r = await q.query<SummaryRow>(
      `SELECT s."chatId", c."ownerId", c."personal", s."uptoSeq", s."sealed", s."text", s."connectionId", s."provider",
              s."model", s."updatedAt"
         FROM "chat_summary" s JOIN "chat" c ON c."id" = s."chatId" WHERE s."chatId" = $1`,
      [chatId],
    );
    return r.rows[0] ?? null;
  }

  /** Текст пересказа: личный — расшифровать (ошибки хранилища — наружу). */
  async function summaryText(row: SummaryRow): Promise<string | null> {
    if (row.sealed === null) return cleanSummary(row.text);
    const [v] = await unsealMany(row.ownerId, [row.sealed]);
    return cleanSummary((v as { text?: unknown } | null)?.text);
  }

  const toSummary = (row: SummaryRow, text: string): ChatSummary => ({
    chatId: row.chatId,
    uptoSeq: row.uptoSeq,
    text,
    responder: { connectionId: row.connectionId, provider: row.provider, model: row.model },
    updatedAt: row.updatedAt.toISOString(),
  });

  /** Название чата для индекса и записи: личный — расшифровать. */
  async function chatTitle(chat: { ownerId: string; personal: boolean; plainTitle: string; titleSealed: Buffer | null }): Promise<string> {
    if (chat.personal && chat.titleSealed !== null) {
      const [v] = await unsealMany(chat.ownerId, [chat.titleSealed]);
      if (typeof v === 'string' && v.trim() !== '') return v;
    }
    return chat.personal ? 'chat' : chat.plainTitle;
  }

  /**
   * Личное (пересказы личных чатов, вещи personal и личные по происхождению) выходит только в личный чат его
   * владельца (Т05.26, решение тимлида #222 7935940226): неличный чат видят другие (Мастер), и что попало в его
   * запрос, части ответа или «использовано», они прочтут. Здесь — личный ли чат человека, откуда идёт обращение.
   */
  async function personalHere(actor: JournalActor, chatId: string | undefined): Promise<boolean> {
    if (chatId === undefined || !isUuid(chatId) || !isUuid(actor.id)) return false;
    const r = await pool.query<{ personal: boolean }>('SELECT c."personal" FROM "chat" c WHERE c."id" = $1 AND c."ownerId" = $2', [chatId, actor.id]);
    return r.rows[0]?.personal === true;
  }

  /** Вещь не личная — или личная, но своя и обращение из своего личного чата. */
  const thingAllowed = (t: string, viewer: string, personal: boolean): string =>
    personal
      ? `((${t}."visibility" <> 'personal' AND NOT ${t}."personalOrigin") OR ${t}."authorId" = ${viewer})`
      : `(${t}."visibility" <> 'personal' AND NOT ${t}."personalOrigin")`;

  async function journalRead(reader: MemoryReader, ref: string, objectId: string | null, found: boolean): Promise<void> {
    await journal.record({
      action: 'memory.read',
      person: person(reader.actor),
      via: { kind: 'agent', id: reader.agentId },
      ...(reader.chatId !== undefined ? { place: { chatId: reader.chatId, messageId: reader.messageId ?? null } } : {}),
      ...(objectId !== null ? { object: { type: 'thing', id: objectId } } : {}),
      change: { ref: { after: ref.slice(0, 80) }, result: { after: found ? 'found' : 'denied' } },
    });
  }

  return {
    async getSummary(actor, chatId) {
      const chat = await openChat(pool, actor, chatId);
      if (!chat) return { ok: false, error: 'not-found' };
      const row = await summaryRow(pool, chat.id);
      if (!row) return { ok: true, value: null };
      const text = await summaryText(row);
      return { ok: true, value: text === null ? null : toSummary(row, text) };
    },

    async putSummary(actor, chatId, input) {
      const text = cleanSummary(input.text);
      if (text === null || !Number.isSafeInteger(input.uptoSeq) || input.uptoSeq < 1) return { ok: false, error: 'bad-summary' };
      const before = await openChat(pool, actor, chatId);
      if (!before) return { ok: false, error: 'not-found' };
      if (before.ownerId !== actor.id) return { ok: false, error: 'forbidden' };
      // Шифр личного — до транзакции: при запертом хранилище ничего не пишется (как сообщения 3.1).
      const sealed = before.personal ? await seal(before.ownerId, { text }) : null;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const chat = await openChat(client, actor, chatId, true);
        if (!chat || chat.ownerId !== actor.id) {
          await client.query('ROLLBACK');
          return { ok: false, error: 'not-found' };
        }
        // Пересказ не уходит назад: более старый (гонка двух пересказов) не заменяет новый.
        await client.query(
          `INSERT INTO "chat_summary" ("chatId", "uptoSeq", "formatVersion", "sealed", "text", "connectionId", "provider", "model")
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT ("chatId") DO UPDATE SET
             "uptoSeq" = EXCLUDED."uptoSeq", "formatVersion" = EXCLUDED."formatVersion", "sealed" = EXCLUDED."sealed",
             "text" = EXCLUDED."text", "connectionId" = EXCLUDED."connectionId", "provider" = EXCLUDED."provider",
             "model" = EXCLUDED."model", "updatedAt" = now()
           WHERE "chat_summary"."uptoSeq" <= EXCLUDED."uptoSeq"`,
          [
            chat.id,
            input.uptoSeq,
            MEMORY_FORMAT_VERSION,
            sealed,
            sealed === null ? text : null,
            input.responder.connectionId,
            input.responder.provider,
            input.responder.model,
          ],
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
      const row = await summaryRow(pool, before.id);
      if (!row) return { ok: false, error: 'not-found' };
      const stored = await summaryText(row);
      return stored === null ? { ok: false, error: 'not-found' } : { ok: true, value: toSummary(row, stored) };
    },

    async indexCandidates(actor, options = {}) {
      if (!isUuid(actor.id)) return [];
      const master = await isMaster(pool, actor.id);
      const personal = await personalHere(actor, options.exceptChatId);
      const things = await pool.query<{ id: string; title: string; kind: string; type: string; subtype: string | null; createdAt: Date; nameSealed: Buffer | null }>(
        `SELECT t."id", t."title", t."kind", t."type", t."subtype", t."createdAt", f."nameSealed"
           FROM "thing" t LEFT JOIN "file" f ON f."id" = t."id"
          WHERE t."kind" NOT IN ('chat', 'agent') AND ${opens('t', '$1', '$2')} AND ${thingAllowed('t', '$1', personal)}
          ORDER BY t."createdAt" DESC, t."id" LIMIT $3`,
        [actor.id, master, MEMORY_LIMITS.thingCandidates],
      );
      // Имена своих личных файлов (5.2); хранилище заперто — эти файлы пропускаются молча, как личные пересказы.
      const names = await fileNames(actor.id, things.rows);
      const out: IndexCandidate[] = things.rows.filter((r) => r.nameSealed === null || names.has(r.id)).map((r) => ({
        ref: `thing:${r.id}`,
        title: oneLine(names.get(r.id) ?? r.title, 300),
        line: oneLine([r.kind, r.type, r.subtype].filter((x): x is string => typeof x === 'string' && x !== '').join(' / '), MEMORY_LIMITS.lineMax),
        at: r.createdAt.toISOString(),
      }));
      // Пересказы своих других чатов: только владелец (индекс строится для человека чата).
      const except = options.exceptChatId !== undefined && isUuid(options.exceptChatId) ? options.exceptChatId : null;
      const chats = await pool.query<SummaryRow & { plainTitle: string; titleSealed: Buffer | null }>(
        `SELECT s."chatId", c."ownerId", c."personal", s."uptoSeq", s."sealed", s."text", s."connectionId", s."provider",
                s."model", s."updatedAt", t."title" AS "plainTitle", c."titleSealed"
           FROM "chat_summary" s JOIN "chat" c ON c."id" = s."chatId" JOIN "thing" t ON t."id" = c."id"
          WHERE c."ownerId" = $1 AND ($2::uuid IS NULL OR c."id" <> $2::uuid) AND ($4::boolean OR NOT c."personal")
          ORDER BY coalesce(c."lastMessageAt", c."createdAt") DESC, c."id" LIMIT $3`,
        [actor.id, except, MEMORY_LIMITS.chatCandidates, personal],
      );
      const plainRows = chats.rows.filter((r) => r.sealed === null);
      const sealedRows = chats.rows.filter((r) => r.sealed !== null);
      for (const r of plainRows) {
        const text = cleanSummary(r.text);
        if (text === null) continue;
        out.push({ ref: `chat:${r.chatId}`, title: oneLine(r.plainTitle, 300), line: oneLine(text, MEMORY_LIMITS.lineMax), at: r.updatedAt.toISOString() });
      }
      if (sealedRows.length > 0) {
        // Личные: одной пачкой и пересказы, и названия. Хранилище заперто — личные пропускаются молча (правка 3).
        try {
          const items = sealedRows.flatMap((r) => [r.sealed as Buffer, ...(r.titleSealed !== null ? [r.titleSealed] : [])]);
          const opened = await unsealMany(actor.id, items);
          let i = 0;
          for (const r of sealedRows) {
            const text = cleanSummary((opened[i++] as { text?: unknown } | null)?.text);
            const title = r.titleSealed !== null ? opened[i++] : null;
            if (text === null) continue;
            out.push({
              ref: `chat:${r.chatId}`,
              title: oneLine(typeof title === 'string' && title.trim() !== '' ? title : 'chat', 300),
              line: oneLine(text, MEMORY_LIMITS.lineMax),
              at: r.updatedAt.toISOString(),
            });
          }
        } catch (err) {
          if (!vaultShut(err)) throw err;
        }
      }
      return out;
    },

    async openFile(reader, id) {
      const ref = `file:${id}`;
      let found: ReadableFile | null = null;
      if (isUuid(id) && isUuid(reader.actor.id)) {
        const personal = await personalHere(reader.actor, reader.chatId);
        const r = await pool.query<{ id: string; mime: string; sizeBytes: string; sealedKey: Buffer | null }>(
          `SELECT f."id", f."mime", f."sizeBytes", f."sealedKey" FROM "file" f JOIN "thing" t ON t."id" = f."id"
            WHERE f."id" = $1 AND f."state" = 'ready' AND ${opens('t', '$2', '$3')} AND ${thingAllowed('t', '$2', personal)}`,
          [id, reader.actor.id, await isMaster(pool, reader.actor.id)],
        );
        const row = r.rows[0];
        if (row) {
          try {
            const key = row.sealedKey === null ? null : Buffer.from(await vault().decryptPersonal(reader.actor.id, new Uint8Array(row.sealedKey)));
            found = { file: { id: row.id, mime: row.mime, sizeBytes: Number(row.sizeBytes) }, key };
          } catch (err) {
            if (!vaultShut(err)) throw err;
          }
        }
      }
      // Журнал — до байтов: не записалось — содержимое не отдаётся.
      await journalRead(reader, ref, found?.file.id ?? null, found !== null);
      return found;
    },

    async readRecord(reader, ref) {
      const parsed = parseMemoryRef(ref);
      const shown = typeof ref === 'string' ? ref : '';
      if (!parsed || !isUuid(reader.actor.id)) {
        await journalRead(reader, shown, null, false);
        return null;
      }
      const personal = await personalHere(reader.actor, reader.chatId);
      if (parsed.kind === 'thing') {
        const master = await isMaster(pool, reader.actor.id);
        const r = await pool.query<{ id: string; title: string; kind: string; type: string; subtype: string | null; createdAt: Date; nameSealed: Buffer | null; mime: string | null }>(
          `SELECT t."id", t."title", t."kind", t."type", t."subtype", t."createdAt", f."nameSealed", f."mime"
             FROM "thing" t LEFT JOIN "file" f ON f."id" = t."id"
            WHERE t."id" = $1 AND t."kind" NOT IN ('chat', 'agent') AND ${opens('t', '$2', '$3')} AND ${thingAllowed('t', '$2', personal)}`,
          [parsed.id, reader.actor.id, master],
        );
        const row = r.rows[0];
        const names = await fileNames(reader.actor.id, r.rows);
        const t = row === undefined || (row.nameSealed !== null && !names.has(row.id)) ? undefined : { ...row, title: names.get(row.id) ?? row.title };
        await journalRead(reader, shown, t ? parsed.id : null, t !== undefined);
        if (!t) return null;
        const text = [
          `Title: ${t.title}`,
          `Kind: ${t.kind}`,
          `Type: ${t.type}${t.subtype ? ` / ${t.subtype}` : ''}`,
          `Created: ${t.createdAt.toISOString()}`,
          // Запись о файле — не сам файл: модель не должна думать, что прочитала его (5.2, Т16.12).
          ...(t.mime !== null ? [`File type: ${t.mime}`, 'The content of this file is not included in this record.'] : []),
        ].join('\n');
        return { ref: `thing:${t.id}`, title: t.title, text: [...text].slice(0, MEMORY_LIMITS.recordMax).join('') };
      }
      // Пересказ чата: только если человек открывает чат (Т05.26); личный — только в личный чат владельца, иначе как
      // несуществующий; личный при запертом хранилище — как «нет» (правка 3).
      const chat = await openChat(pool, reader.actor, parsed.id);
      let record: MemoryRecord | null = null;
      if (chat && (!chat.personal || (personal && chat.ownerId === reader.actor.id))) {
        const row = await summaryRow(pool, chat.id);
        if (row) {
          try {
            const text = await summaryText(row);
            const title = await chatTitle(chat);
            if (text !== null) record = { ref: `chat:${chat.id}`, title, text: [...`Title: ${title}\nKind: chat summary\nSummary:\n${text}`].slice(0, MEMORY_LIMITS.recordMax).join('') };
          } catch (err) {
            if (!vaultShut(err)) throw err;
          }
        }
      }
      await journalRead(reader, shown, record ? parsed.id : null, record !== null);
      return record;
    },
  };
}
