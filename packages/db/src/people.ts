// Люди, приглашения и почтовый сервис (карточка 1.4; Т03.04, Т03.07, Т03.09, Т03.13, Т01.13–Т01.15, Т01.19).
// По правилу шва SQL живёт здесь, в packages/db; наружу — функции интерфейса People.
import type pg from 'pg';
import { hashPassword } from 'better-auth/crypto';
import { isValidEmail, isValidPassword, normalizeEmail } from './auth.js';
import type { FieldChange, Journal, JournalActor } from './journal.js';
import { INVITE_TTL_MS, hashInviteToken, inviteState, isWellFormedToken, newInviteToken, type InviteState } from './invite-token.js';

/** Имя ключа почтового сервиса за швом секретов ("system_secret"), рядом с ключом подписи сессий из 1.3. */
export const MAIL_KEY_SECRET = 'mail.key';

export interface Person {
  readonly id: string;
  readonly email: string;
  readonly isMaster: boolean;
  readonly createdAt: Date;
  /** Роль человека (5.1); null — не назначена, прав по роли нет. */
  readonly role: { readonly id: string; readonly builtin: 'master' | 'user' | null; readonly name: string } | null;
}

export interface PendingInvitation {
  readonly id: string;
  readonly email: string;
  readonly createdAt: Date;
  readonly expiresAt: Date;
}

export type CreateInvitationResult =
  | { readonly ok: true; readonly token: string; readonly email: string; readonly expiresAt: Date }
  | { readonly ok: false; readonly error: 'bad-email' | 'exists' };

/** Состояние ссылки приглашения; 'unknown' — такой ссылки нет (выдумана или испорчена). */
export type InvitationLookup = { readonly state: InviteState | 'unknown'; readonly email?: string };

export type AcceptInvitationResult =
  | { readonly ok: true; readonly userId: string; readonly email: string }
  | { readonly ok: false; readonly error: 'invalid' | 'bad-password' | 'exists' };

/** Настройки почты для экрана: без ключа, только признак, что ключ сохранён. */
export interface MailSettingsView {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly from: string;
  /** Сертификат сервера (PEM), пусто — проверка по системным центрам (Т01.19). Не секрет. */
  readonly ca: string;
  readonly hasKey: boolean;
}

/** Настройки почты для отправки письма: с ключом. Наружу из сервера не отдаются. */
export interface MailSettingsForSend {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly key: string;
  readonly from: string;
  readonly ca: string;
}

export interface MailSettingsInput {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly from: string;
  readonly ca: string;
  /** Пусто или нет — прежний ключ остаётся (Т01.14: замена ключа — одним полем). */
  readonly key?: string;
}

export interface People {
  /** Э81: люди Системы, по времени появления. */
  list(): Promise<Person[]>;
  /** Э81: действующие приглашения (не использованы, не погашены, не просрочены). */
  pendingInvitations(): Promise<PendingInvitation[]>;
  /**
   * Новое приглашение. Прежние действующие на тот же адрес гаснут. Адрес уже есть среди людей — 'exists'.
   * Право приглашать проверяет сервер (этап 1: только Мастер). Пишется в журнал (invite.created) до фиксации.
   */
  createInvitation(email: string, invitedBy: JournalActor): Promise<CreateInvitationResult>;
  /** Э02: что за ссылка. */
  lookupInvitation(token: string): Promise<InvitationLookup>;
  /**
   * Э02: задать пароль по ссылке. Ссылка гаснет в той же транзакции, где создаётся учётка: второй раз
   * по ней не войти даже двумя одновременными запросами. Вход после этого делает сервер.
   * Пишется в журнал (invite.accepted) до фиксации.
   */
  acceptInvitation(token: string, password: string): Promise<AcceptInvitationResult>;
  /** Э84: настройки почты для экрана; null — почтовый сервис не подключён. */
  mailSettings(): Promise<MailSettingsView | null>;
  /** Настройки почты с ключом — для отправки; null — сервис не подключён. Читается при каждом письме (Т01.14). */
  mailSettingsForSend(): Promise<MailSettingsForSend | null>;
  /**
   * Сохранить настройки почты. Проверку полей делает сервер (@system/mail). Изменение пишется в журнал
   * (settings.changed: что было → что стало, ключ — без значения) до фиксации; без изменений записи нет.
   */
  saveMailSettings(input: MailSettingsInput, by: JournalActor): Promise<void>;
}

/**
 * «Было → стало» настроек почты для журнала: только изменённые поля. Сертификат — «задан / нет» (длинный PEM
 * в журнал не идёт), ключ — только то, что он задан или заменён: значение имени поля «mail-key» журнал скрывает.
 */
export function mailChange(
  prev: { host: string; port: number; user: string; from: string; ca: string } | null,
  next: MailSettingsInput,
  hadKey: boolean,
): Record<string, FieldChange> {
  const out: Record<string, FieldChange> = {};
  const was = (v: string | number | undefined): string | number | null => (v === undefined || v === '' ? null : v);
  const pairs: [string, string | number | undefined, string | number][] = [
    ['mail-host', prev?.host, next.host],
    ['mail-port', prev?.port, next.port],
    ['mail-user', prev?.user, next.user],
    ['mail-from', prev?.from, next.from],
  ];
  for (const [field, before, after] of pairs) {
    if (was(before) !== was(after)) out[field] = { before: was(before), after: was(after) };
  }
  const caBefore = prev !== null && prev.ca !== '' ? 'set' : 'none';
  const caAfter = next.ca !== '' ? 'set' : 'none';
  if (caBefore !== caAfter || (prev !== null && prev.ca !== next.ca)) out['mail-certificate'] = { before: caBefore, after: caAfter };
  if (next.key !== undefined && next.key !== '') out['mail-key'] = { before: hadKey ? 'set' : 'none', after: 'replaced' };
  return out;
}

/** Ключ замка на адрес: два одновременных приглашения на один адрес не оставляют двух действующих ссылок. */
const INVITE_LOCK_SPACE = 1_797_110_001;

export function createPeople(pool: pg.Pool, journal: Journal): People {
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

  return {
    async list() {
      const r = await pool.query<{
        id: string;
        email: string;
        createdAt: Date;
        isMaster: boolean;
        roleId: string | null;
        roleBuiltin: 'master' | 'user' | null;
        roleName: string | null;
      }>(
        `SELECT u."id", u."email", u."createdAt", (i."masterUserId" IS NOT NULL) AS "isMaster",
                r."id" AS "roleId", r."builtin" AS "roleBuiltin", r."name" AS "roleName"
         FROM "user" AS u LEFT JOIN "installation" AS i ON i."masterUserId" = u."id"
         LEFT JOIN "person_role" AS p ON p."userId" = u."id"
         LEFT JOIN "role" AS r ON CASE WHEN i."masterUserId" IS NOT NULL THEN r."builtin" = 'master' ELSE r."id" = p."roleId" END
         ORDER BY u."createdAt", u."email"`,
      );
      return r.rows.map((row) => ({
        id: row.id,
        email: row.email,
        isMaster: row.isMaster,
        createdAt: row.createdAt,
        role: row.roleId === null || row.roleName === null ? null : { id: row.roleId, builtin: row.roleBuiltin, name: row.roleName },
      }));
    },

    async pendingInvitations() {
      const r = await pool.query<{ id: string; email: string; createdAt: Date }>(
        `SELECT "id", "email", "createdAt" FROM "invitation"
         WHERE "usedAt" IS NULL AND "revokedAt" IS NULL AND "createdAt" > now() - make_interval(secs => $1)
         ORDER BY "createdAt" DESC`,
        [INVITE_TTL_MS / 1000],
      );
      return r.rows.map((row) => ({
        id: row.id,
        email: row.email,
        createdAt: row.createdAt,
        expiresAt: new Date(row.createdAt.getTime() + INVITE_TTL_MS),
      }));
    },

    async createInvitation(rawEmail, invitedBy) {
      const email = normalizeEmail(rawEmail);
      if (!isValidEmail(email)) return { ok: false, error: 'bad-email' };
      const { token, hash } = newInviteToken();
      return inTransaction(async (client): Promise<CreateInvitationResult> => {
        await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [INVITE_LOCK_SPACE, email]);
        const existing = await client.query('SELECT 1 FROM "user" WHERE lower("email") = $1', [email]);
        if (existing.rowCount !== 0) return { ok: false, error: 'exists' };
        // Повторное приглашение на тот же адрес гасит прежнюю ссылку (карточка 1.4, п. 3).
        const revoked = await client.query(
          'UPDATE "invitation" SET "revokedAt" = now() WHERE "email" = $1 AND "usedAt" IS NULL AND "revokedAt" IS NULL',
          [email],
        );
        const r = await client.query<{ id: string; createdAt: Date }>(
          'INSERT INTO "invitation" ("email", "tokenHash", "invitedBy") VALUES ($1, $2, $3) RETURNING "id", "createdAt"',
          [email, hash, invitedBy.id],
        );
        const row = r.rows[0];
        if (row === undefined) throw new Error('приглашение: база не вернула запись');
        const createdAt = row.createdAt;
        // Запись в журнал — до фиксации: не записалось — приглашения нет и письмо не уходит (Т13.02). Ссылка не пишется.
        const change: Record<string, FieldChange> = { invitee: { after: email }, invitation: { before: 'none', after: 'valid' } };
        if ((revoked.rowCount ?? 0) > 0) change['previous-invitation'] = { before: 'valid', after: 'revoked' };
        await journal.record({
          action: 'invite.created',
          person: { id: invitedBy.id, label: invitedBy.email },
          object: { type: 'invitation', id: row.id },
          change,
        });
        return { ok: true, token, email, expiresAt: new Date(createdAt.getTime() + INVITE_TTL_MS) };
      });
    },

    async lookupInvitation(token) {
      if (!isWellFormedToken(token)) return { state: 'unknown' };
      const r = await pool.query<{ email: string; createdAt: Date; usedAt: Date | null; revokedAt: Date | null; now: Date }>(
        'SELECT "email", "createdAt", "usedAt", "revokedAt", now() AS "now" FROM "invitation" WHERE "tokenHash" = $1',
        [hashInviteToken(token)],
      );
      const row = r.rows[0];
      if (row === undefined) return { state: 'unknown' };
      const state = inviteState({ tokenHash: '', createdAt: row.createdAt, usedAt: row.usedAt, revokedAt: row.revokedAt }, row.now);
      // Адрес показывается только по действующей ссылке.
      return state === 'valid' ? { state, email: row.email } : { state };
    },

    async acceptInvitation(token, password) {
      if (!isWellFormedToken(token)) return { ok: false, error: 'invalid' };
      if (!isValidPassword(password)) return { ok: false, error: 'bad-password' };
      return inTransaction(async (client): Promise<AcceptInvitationResult> => {
        const r = await client.query<{
          id: string;
          email: string;
          createdAt: Date;
          usedAt: Date | null;
          revokedAt: Date | null;
          now: Date;
        }>(
          `SELECT "id", "email", "createdAt", "usedAt", "revokedAt", now() AS "now"
           FROM "invitation" WHERE "tokenHash" = $1 FOR UPDATE`,
          [hashInviteToken(token)],
        );
        const inv = r.rows[0];
        if (inv === undefined) return { ok: false, error: 'invalid' };
        const state = inviteState({ tokenHash: '', createdAt: inv.createdAt, usedAt: inv.usedAt, revokedAt: inv.revokedAt }, inv.now);
        if (state !== 'valid') return { ok: false, error: 'invalid' };
        const existing = await client.query('SELECT 1 FROM "user" WHERE lower("email") = $1', [inv.email]);
        if (existing.rowCount !== 0) return { ok: false, error: 'exists' };
        // Пароль хешируется только по действующей ссылке (scrypt дорогой; выдуманный код его не запускает).
        const passwordHash = await hashPassword(password);
        const u = await client.query<{ id: string }>(
          'INSERT INTO "user" ("name", "email", "emailVerified") VALUES ($1, $1, true) RETURNING "id"',
          [inv.email],
        );
        const userId = u.rows[0]?.id;
        if (userId === undefined) throw new Error('приглашение: база не вернула id нового человека');
        // Учётка пароля — как её заводит Better Auth (так же, как установщик в 1.3).
        await client.query(
          'INSERT INTO "account" ("accountId", "providerId", "userId", "password", "updatedAt") VALUES ($1, $2, $3, $4, now())',
          [userId, 'credential', userId, passwordHash],
        );
        // Приглашённый входит пользователем без особых прав (Т11.26); роль потом меняет Мастер.
        await client.query(`INSERT INTO "person_role" ("userId", "roleId") SELECT $1, "id" FROM "role" WHERE "builtin" = 'user'`, [userId]);
        await client.query('UPDATE "invitation" SET "usedAt" = now(), "userId" = $2 WHERE "id" = $1', [inv.id, userId]);
        // Кто — сам приглашённый (его адрес из приглашения); пароль не пишется.
        await journal.record({
          action: 'invite.accepted',
          person: { id: userId, label: inv.email },
          object: { type: 'invitation', id: inv.id },
          change: { invitation: { before: 'valid', after: 'used' }, account: { before: 'none', after: 'created' } },
        });
        return { ok: true, userId, email: inv.email };
      });
    },

    async mailSettings() {
      const r = await pool.query<{ host: string; port: number; user: string; from: string; ca: string; hasKey: boolean }>(
        `SELECT m."host", m."port", m."user", m."from", m."ca",
                EXISTS (SELECT 1 FROM "system_secret" WHERE "name" = $1 AND "value" <> '') AS "hasKey"
         FROM "mail_settings" AS m`,
        [MAIL_KEY_SECRET],
      );
      return r.rows[0] ?? null;
    },

    async mailSettingsForSend() {
      const r = await pool.query<MailSettingsForSend>(
        `SELECT m."host", m."port", m."user", m."from", m."ca", COALESCE(s."value", '') AS "key"
         FROM "mail_settings" AS m LEFT JOIN "system_secret" AS s ON s."name" = $1`,
        [MAIL_KEY_SECRET],
      );
      return r.rows[0] ?? null;
    },

    async saveMailSettings(input, by) {
      await inTransaction(async (client) => {
        // Прежние значения — под замком строки, чтобы «было» в журнале совпадало с тем, что заменили.
        const prev = await client.query<{ host: string; port: number; user: string; from: string; ca: string }>(
          'SELECT "host", "port", "user", "from", "ca" FROM "mail_settings" FOR UPDATE',
        );
        const hadKey = await client.query<{ value: string }>('SELECT "value" FROM "system_secret" WHERE "name" = $1 FOR UPDATE', [
          MAIL_KEY_SECRET,
        ]);
        await client.query(
          `INSERT INTO "mail_settings" ("host", "port", "user", "from", "ca", "updatedAt") VALUES ($1, $2, $3, $4, $5, now())
           ON CONFLICT ("single") DO UPDATE SET "host" = EXCLUDED."host", "port" = EXCLUDED."port", "user" = EXCLUDED."user",
             "from" = EXCLUDED."from", "ca" = EXCLUDED."ca", "updatedAt" = now()`,
          [input.host, input.port, input.user, input.from, input.ca],
        );
        if (input.key !== undefined && input.key !== '') {
          await client.query(
            `INSERT INTO "system_secret" ("name", "value") VALUES ($1, $2)
             ON CONFLICT ("name") DO UPDATE SET "value" = EXCLUDED."value"`,
            [MAIL_KEY_SECRET, input.key],
          );
        }
        const change = mailChange(prev.rows[0] ?? null, input, (hadKey.rows[0]?.value ?? '') !== '');
        if (Object.keys(change).length > 0) {
          await journal.record({
            action: 'settings.changed',
            person: { id: by.id, label: by.email },
            object: { type: 'setting', id: 'mail' },
            change,
          });
        }
      });
    },
  };
}
