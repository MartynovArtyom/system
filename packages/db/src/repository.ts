// Подключение репозитория Системы (карточка 7.1; Т18.11; договор #633 8145708232, хранение ключа — 8148207572, 8148262653,
// 8148289720). Одно на установку, вводит и видит его только Мастер. Ключ GitHub закрыт не ключом личного, а ключом сервера:
// иначе после перезагрузки агент не прочёл бы код, пока Мастер не введёт код личного. Ключ сервера выводится из пароля базы;
// самого пароля в копии базы нет.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import type pg from 'pg';
import type { DatabaseConfig } from './config.js';
import { isUuid, type Journal, type JournalActor } from './journal.js';

export const REPOSITORY_RIGHTS = ['contents', 'pull-requests', 'issues', 'actions', 'workflows', 'statuses'] as const;
export type RepositoryRight = (typeof REPOSITORY_RIGHTS)[number];
export type RepositoryCheckedState = 'connected' | 'missing-rights' | 'expired' | 'unreachable';

/** Что показала проверка ключа. */
export interface RepositoryCheck {
  readonly state: RepositoryCheckedState;
  readonly missingRights: readonly RepositoryRight[];
}

export interface RepositoryView extends RepositoryCheck {
  readonly kind: 'key';
  readonly owner: string;
  readonly name: string;
  readonly keyLast4: string;
  readonly keyExpiresAt: Date | null;
  readonly oldKind: boolean;
  readonly public: boolean;
  /** Ключ не открывается ключом этого сервера: базу подняли в другом месте. Подключают заново. */
  readonly readable: boolean;
}

export interface RepositoryInput extends RepositoryCheck {
  readonly owner: string;
  readonly name: string;
  readonly key: string;
  readonly keyExpiresAt: Date | null;
  readonly oldKind: boolean;
  readonly public: boolean;
}

/** Чем ходить в GitHub. Токен живёт только в памяти сервера. */
export interface RepositoryAccess {
  readonly ownerId: string;
  readonly owner: string;
  readonly name: string;
  readonly token: string;
  readonly stamp: string;
}
export type RepositoryAccessResult = { readonly ok: true; readonly value: RepositoryAccess } | { readonly ok: false; readonly error: 'none' | 'reconnect' | 'expired' };

export interface Repository {
  /** Не Мастеру — null, как если бы подключения не было. */
  view(actor: JournalActor): Promise<RepositoryView | null>;
  /** Записать проверенный ключ; прежний заменяется. false — не Мастер. */
  save(actor: JournalActor, input: RepositoryInput): Promise<boolean>;
  /** Стереть подключение. false — не Мастер. Подключения нет — ничего. */
  remove(actor: JournalActor): Promise<boolean>;
  /**
   * Единственное место, где ключ открывается. Каждый раз сверяет, что подключивший — Мастер сейчас; уже нет — подключение
   * стирается. again — для новой проверки: и когда срок вышел или GitHub ключ не принял.
   */
  access(again?: boolean): Promise<RepositoryAccessResult>;
  /** Итог проверки того ключа, с которым её делали. */
  noteCheck(stamp: string, check: RepositoryCheck & { readonly keyExpiresAt?: Date | null; readonly public?: boolean }): Promise<void>;
}

/** Чем закрыт шифротекст: d1 — ключом из пароля базы. Незнакомая отметка не открывается ничем: другой ключ наугад не пробуется. */
const MARK = 'd1';
const NONCE = 12;
const TAG = 16;

/** Пароля нет (строка подключения для разработки) — null: такой ключ вывел бы любой. Метка назначения у ключа своя: для другого он не годится, и пароль из него не восстановить. */
function serverKey(config: DatabaseConfig): Buffer | null {
  const base = 'connectionString' in config ? decodeURIComponent(new URL(config.connectionString).password) : config.password;
  if (!base) return null;
  return Buffer.from(hkdfSync('sha256', base, '', 'system repository access d1', 32));
}

/** К чему привязан шифротекст: переставленный к другому репозиторию или с другой отметкой не откроется. */
const boundTo = (mark: string, kind: string, owner: string, name: string): Buffer => Buffer.from(JSON.stringify([mark, kind, owner, name]), 'utf8');

export function sealAccess(key: Buffer, kind: string, owner: string, name: string, secret: string): Buffer {
  const nonce = randomBytes(NONCE);
  const c = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG });
  c.setAAD(boundTo(MARK, kind, owner, name));
  const body = Buffer.concat([c.update(secret, 'utf8'), c.final()]);
  return Buffer.concat([Buffer.from(MARK, 'latin1'), nonce, c.getAuthTag(), body]);
}

/** Не открылось — null: другой пароль базы, другая отметка, подмена. */
export function openAccess(key: Buffer, kind: string, owner: string, name: string, sealed: Buffer): string | null {
  const head = MARK.length;
  if (sealed.length <= head + NONCE + TAG || sealed.toString('latin1', 0, head) !== MARK) return null;
  try {
    const d = createDecipheriv('aes-256-gcm', key, sealed.subarray(head, head + NONCE), { authTagLength: TAG });
    d.setAAD(boundTo(MARK, kind, owner, name));
    d.setAuthTag(sealed.subarray(head + NONCE, head + NONCE + TAG));
    return Buffer.concat([d.update(sealed.subarray(head + NONCE + TAG)), d.final()]).toString('utf8');
  } catch {
    return null;
  }
}

interface Row {
  ownerId: string;
  email: string;
  isMaster: boolean;
  kind: 'key';
  owner: string;
  name: string;
  keySealed: Buffer;
  keyLast4: string;
  keyExpiresAt: Date | null;
  oldKind: boolean;
  public: boolean;
  state: RepositoryCheckedState;
  missingRights: RepositoryRight[];
  stamp: string;
}

const SELECT = `SELECT r.*, u."email", EXISTS (SELECT 1 FROM "installation" i WHERE i."masterUserId" = r."ownerId") AS "isMaster"
  FROM "repository" r JOIN "user" u ON u."id" = r."ownerId"`;

export function createRepository(pool: pg.Pool, journal: Journal, config: DatabaseConfig): Repository {
  const key = serverKey(config);
  const open = (r: Row): string | null => (key === null ? null : openAccess(key, r.kind, r.owner, r.name, r.keySealed));
  const fullName = (r: { owner: string; name: string }): string => `${r.owner}/${r.name}`;

  async function isMaster(q: pg.Pool | pg.PoolClient, personId: string): Promise<boolean> {
    if (!isUuid(personId)) return false;
    return (await q.query('SELECT 1 FROM "installation" WHERE "masterUserId" = $1', [personId])).rowCount !== 0;
  }

  const read = async (q: pg.Pool | pg.PoolClient): Promise<Row | null> => (await q.query<Row>(SELECT)).rows[0] ?? null;

  /** Изменение и запись в журнал — одной транзакцией; изменения идут по очереди. */
  async function changing<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('repository'))`);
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

  const person = (actor: JournalActor) => ({ id: actor.id, label: actor.email });
  const OBJECT = { type: 'repository', id: 'system' } as const;

  return {
    async view(actor) {
      if (!(await isMaster(pool, actor.id))) return null;
      const row = await read(pool);
      if (row === null || !row.isMaster) return null;
      return {
        kind: row.kind,
        owner: row.owner,
        name: row.name,
        state: row.state,
        missingRights: row.missingRights,
        keyLast4: row.keyLast4,
        keyExpiresAt: row.keyExpiresAt,
        oldKind: row.oldKind,
        public: row.public,
        readable: open(row) !== null,
      };
    },

    save: (actor, input) =>
      changing(async (client) => {
        if (!(await isMaster(client, actor.id))) return false;
        if (key === null) throw new Error('репозиторий: у базы нет пароля, ключ закрыть нечем');
        const before = await read(client);
        await client.query(
          `INSERT INTO "repository" ("ownerId", "kind", "owner", "name", "keySealed", "keyLast4", "keyExpiresAt", "oldKind", "public", "state", "missingRights")
           VALUES ($1, 'key', $2, $3, $4, $5, $6, $7, $8, $9, $10)
           ON CONFLICT ("only") DO UPDATE SET "ownerId" = excluded."ownerId", "kind" = excluded."kind", "owner" = excluded."owner", "name" = excluded."name",
             "keySealed" = excluded."keySealed", "keyLast4" = excluded."keyLast4", "keyExpiresAt" = excluded."keyExpiresAt", "oldKind" = excluded."oldKind",
             "public" = excluded."public", "state" = excluded."state", "missingRights" = excluded."missingRights", "stamp" = gen_random_uuid(), "updatedAt" = now()`,
          [actor.id, input.owner, input.name, sealAccess(key, 'key', input.owner, input.name, input.key), input.key.slice(-4), input.keyExpiresAt, input.oldKind, input.public, input.state, [...input.missingRights]],
        );
        const same = before !== null && fullName(before) === fullName(input);
        await journal.record({
          action: same ? 'repository.key-replaced' : 'repository.connected',
          person: person(actor),
          object: OBJECT,
          change: { repository: { ...(before !== null ? { before: fullName(before) } : {}), after: fullName(input) } },
        });
        return true;
      }),

    remove: (actor) =>
      changing(async (client) => {
        if (!(await isMaster(client, actor.id))) return false;
        const before = await read(client);
        if (before === null) return true;
        await client.query('DELETE FROM "repository"');
        await journal.record({ action: 'repository.disconnected', person: person(actor), object: OBJECT, change: { repository: { before: fullName(before) } } });
        return true;
      }),

    async access(again = false) {
      const row = await read(pool);
      if (row === null) return { ok: false, error: 'none' };
      if (!row.isMaster) {
        await changing(async (client) => {
          const now = await read(client);
          if (now === null || now.isMaster) return;
          await client.query('DELETE FROM "repository"');
          await journal.record({
            action: 'repository.disconnected',
            person: { id: now.ownerId, label: now.email },
            via: { kind: 'system', id: 'system' },
            object: OBJECT,
            change: { repository: { before: fullName(now) } },
          });
        });
        return { ok: false, error: 'none' };
      }
      const token = open(row);
      if (token === null) return { ok: false, error: 'reconnect' };
      if (!again && (row.state === 'expired' || (row.keyExpiresAt !== null && row.keyExpiresAt.getTime() <= Date.now()))) return { ok: false, error: 'expired' };
      return { ok: true, value: { ownerId: row.ownerId, owner: row.owner, name: row.name, token, stamp: row.stamp } };
    },

    async noteCheck(stamp, check) {
      if (!isUuid(stamp)) return;
      await pool.query(
        `UPDATE "repository" SET "state" = $2, "missingRights" = $3, "keyExpiresAt" = CASE WHEN $4 THEN $5::timestamptz ELSE "keyExpiresAt" END, "public" = coalesce($6, "public"), "updatedAt" = now()
         WHERE "stamp" = $1`,
        [stamp, check.state, [...check.missingRights], check.keyExpiresAt !== undefined, check.keyExpiresAt ?? null, check.public ?? null],
      );
    },
  };
}
