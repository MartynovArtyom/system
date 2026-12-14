// Ключ личного (карточка 2.4; Т08.29, Т01.16, Н.09; решение Р6): хранилище ключей OpenBao — сервис keys в compose.
// Код личного — ключ, которым открывается хранилище (одна доля, порог один). Система его не хранит: отдаёт
// Мастеру один раз при создании. После перезапуска keys хранилище заперто, личное закрыто до ввода кода.
// В хранилище лежат только ключи личного: свой ключ transit на человека. Секреты установки остаются в system_secret.
// Доступ Системы — AppRole с политикой только на свои операции шифрования; корневой доступ отзывается сразу.
// Ни код, ни открытый текст не попадают в журнал, логи и тексты ошибок: ошибки хранилища переписываются здесь.
import type pg from 'pg';
import { isUuid, type Journal, type JournalActor, type JournalRecord } from './journal.js';

/** foreign — хранилище создано, но доступа Системы к нему нет (создал не она или создание оборвалось): личное закрыто. */
export type PersonalKeyState = 'absent' | 'closed' | 'open' | 'foreign';

export const PERSONAL_CLOSED = 'PERSONAL_CLOSED';
export const PERSONAL_ABSENT = 'PERSONAL_ABSENT';
export const KEYS_UNAVAILABLE = 'KEYS_UNAVAILABLE';

/** Личное закрыто: хранилище заперто до ввода кода (наружу 423). */
export class PersonalClosedError extends Error {
  readonly code = PERSONAL_CLOSED;
  constructor() {
    super('личное закрыто до ввода кода');
  }
}

/** Ключ личного ещё не создан (наружу 409). */
export class PersonalAbsentError extends Error {
  readonly code = PERSONAL_ABSENT;
  constructor() {
    super('ключ личного не создан');
  }
}

/** Хранилище ключей не отвечает или ответило не так (наружу 503). Текст без тела запроса и ответа. */
export class KeysUnavailableError extends Error {
  readonly code = KEYS_UNAVAILABLE;
  constructor(what: string) {
    super(`хранилище ключей: ${what}`);
  }
}

export type CreateResult = { readonly ok: true; readonly code: string } | { readonly ok: false; readonly error: 'exists' | 'foreign' };
export type OpenResult = { readonly ok: true } | { readonly ok: false; readonly error: 'wrong-code' | 'not-created' | 'foreign' };

export interface PersonalKeys {
  /**
   * absent — не создан; closed — создан, заперт; open — открыт; foreign — создан не Системой (#133, 7701829379).
   * Недоступно — KeysUnavailableError. by — кто спросил: от его имени один раз пишется personal-key.foreign.
   */
  state(by?: JournalActor): Promise<PersonalKeyState>;
  /** Создать (Мастер; право проверяет вызывающий). Код — один раз в ответе. Уже создан — exists. */
  create(by: JournalActor): Promise<CreateResult>;
  /** Открыть кодом. Неверный код — wrong-code (запись open-failed), состояние прежнее. */
  open(code: string, by: JournalActor): Promise<OpenResult>;
  /** Зашифровать личное человека его ключом; ключ создаётся при первом обращении. */
  encryptPersonal(personId: string, bytes: Uint8Array): Promise<Uint8Array>;
  decryptPersonal(personId: string, bytes: Uint8Array): Promise<Uint8Array>;
  /** Удалить ключ человека безвозвратно: зашифрованное им больше не расшифровать (основа для этапа 11). */
  deletePersonalKey(personId: string): Promise<void>;
  /** Письмо «личное закрыто» после старта: true — ещё не отправлено за это закрытие; отметка ставится сразу. */
  claimClosedNotice(): Promise<boolean>;
  /** Снять отметку письма: письмо не ушло, при следующем старте его пробуют снова. */
  releaseClosedNotice(): Promise<void>;
}

export interface PersonalKeysOptions {
  /** Адрес хранилища в сети compose (SYSTEM_KEYS_ADDR). */
  readonly address: string;
  /** Предел ожидания одного запроса к хранилищу, мс. */
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
  /** Сколько повторять соединение с хранилищем, пока оно перезапускается, мс (по умолчанию 10 с). */
  readonly reconnectMs?: number;
}

/** Где Система держит свой доступ к хранилищу: рядом с секретами установки, без кода он бесполезен. */
export const ROLE_ID_SECRET = 'keys.role-id';
export const SECRET_ID_SECRET = 'keys.secret-id';

const MOUNT = 'personal';
const ROLE = 'system';
const POLICY = 'system-personal';
/** Только свои операции: шифровать (ключ создаётся при первом шифровании), расшифровать, разрешить и выполнить удаление. */
const POLICY_TEXT = [
  `path "${MOUNT}/encrypt/+" { capabilities = ["create", "update"] }`,
  `path "${MOUNT}/decrypt/+" { capabilities = ["update"] }`,
  `path "${MOUNT}/keys/+/config" {`,
  '  capabilities = ["update"]',
  '  allowed_parameters = { "deletion_allowed" = [true] }',
  '}',
  `path "${MOUNT}/keys/+" { capabilities = ["delete"] }`,
].join('\n');

/** Срок создания хранилища и выбора ведущего после открытия, мс. */
const INIT_TIMEOUT_MS = 60_000;

/** Код — ключ хранилища в base64: 32 байта. Больше этого не принимаем вовсе. */
const MAX_CODE = 200;

function keyName(personId: string): string {
  if (!isUuid(personId)) throw new Error('ключ личного: personId не UUID');
  return `p-${personId.toLowerCase()}`;
}

interface BaoResponse {
  readonly status: number;
  readonly body: Record<string, unknown> | null;
}

export function createPersonalKeys(pool: pg.Pool, journal: Journal, options: PersonalKeysOptions): PersonalKeys {
  const base = options.address.replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? 5000;
  const doFetch = options.fetch ?? fetch;
  const reconnectMs = options.reconnectMs ?? 10_000;
  let token: string | null = null;

  /** Запрос к хранилищу. Ошибка сети — KeysUnavailableError без подробностей запроса. */
  async function bao(method: string, path: string, body?: unknown, auth?: string, limitMs = timeoutMs): Promise<BaoResponse> {
    let res: Response;
    try {
      res = await doFetch(`${base}/v1/${path}`, {
        method,
        headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(auth ? { 'X-Vault-Token': auth } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(limitMs),
      });
    } catch {
      throw new KeysUnavailableError('не отвечает');
    }
    const text = await res.text().catch(() => '');
    let parsed: Record<string, unknown> | null;
    try {
      const v: unknown = text === '' ? null : JSON.parse(text);
      parsed = v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : null;
    } catch {
      parsed = null;
    }
    return { status: res.status, body: parsed };
  }

  function fail(what: string, r: BaoResponse): never {
    // Только код ответа: тела хранилища (там могут быть данные запроса) наружу не идут.
    throw new KeysUnavailableError(`${what}: ответ ${r.status}`);
  }

  function data(r: BaoResponse): Record<string, unknown> {
    const d = r.body?.['data'];
    return d !== null && typeof d === 'object' ? (d as Record<string, unknown>) : {};
  }

  async function sealStatus(): Promise<{ initialized: boolean; sealed: boolean }> {
    // Перезапуск keys (compose restart, перезагрузка) — секунды, пока хранилище не слушает: ошибку соединения
    // повторяем до срока, а не отвечаем «недоступно» на первый же промах. Ответ с кодом HTTP не повторяется.
    const until = Date.now() + reconnectMs;
    let r: BaoResponse;
    for (;;) {
      try {
        r = await bao('GET', 'sys/seal-status');
        break;
      } catch (err) {
        if (!(err instanceof KeysUnavailableError) || Date.now() >= until) throw err;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    if (r.status !== 200 || typeof r.body?.['initialized'] !== 'boolean' || typeof r.body['sealed'] !== 'boolean') {
      fail('состояние', r);
    }
    return { initialized: r.body['initialized'] as boolean, sealed: r.body['sealed'] as boolean };
  }

  /** После открытия хранилище raft выбирает себя ведущим; до этого запросы отвечают 503. Ждём до срока. */
  async function waitActive(): Promise<void> {
    const until = Date.now() + INIT_TIMEOUT_MS;
    for (;;) {
      const r = await bao('GET', 'sys/health');
      if (r.status === 200) return;
      if (Date.now() >= until) fail('хранилище не стало ведущим', r);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  async function secret(name: string): Promise<string | null> {
    const r = await pool.query<{ value: string }>('SELECT "value" FROM "system_secret" WHERE "name" = $1', [name]);
    return r.rows[0]?.value ?? null;
  }

  async function record(entry: JournalRecord): Promise<void> {
    await journal.record(entry);
  }

  function entry(action: JournalRecord['action'], by: JournalActor, change?: JournalRecord['change']): JournalRecord {
    return { action, person: { id: by.id, label: by.email }, object: { type: 'personal-key', id: 'installation' }, ...(change ? { change } : {}) };
  }

  /** Токен Системы: вход по AppRole при первой нужде и после отказа (истёк, хранилище перезапускалось). */
  async function login(): Promise<string> {
    const roleId = await secret(ROLE_ID_SECRET);
    const secretId = await secret(SECRET_ID_SECRET);
    if (!roleId || !secretId) throw new KeysUnavailableError('у Системы нет доступа к хранилищу');
    const r = await bao('POST', 'auth/approle/login', { role_id: roleId, secret_id: secretId });
    if (r.status === 503) throw new PersonalClosedError();
    const auth = r.body?.['auth'] as { client_token?: unknown } | undefined;
    if (r.status !== 200 || typeof auth?.client_token !== 'string') fail('вход Системы', r);
    token = auth.client_token;
    return token;
  }

  /** Операция под токеном Системы. Заперто или не создано — свои ошибки; отказ токена — один повторный вход. */
  async function withToken(method: string, path: string, body?: unknown): Promise<BaoResponse> {
    for (let attempt = 0; ; attempt += 1) {
      const t = token ?? (await login());
      const r = await bao(method, path, body, t);
      if (r.status === 503) {
        const s = await sealStatus();
        if (!s.initialized) throw new PersonalAbsentError();
        throw new PersonalClosedError();
      }
      if (r.status === 403 && attempt === 0) {
        token = null;
        continue;
      }
      return r;
    }
  }

  /** Есть ли у Системы свой доступ к хранилищу (значит, создавала она). */
  async function ours(): Promise<boolean> {
    return (await secret(ROLE_ID_SECRET)) !== null && (await secret(SECRET_ID_SECRET)) !== null;
  }

  let foreignRecorded = false;
  /** Чужое хранилище — запись personal-key.foreign один раз за работу процесса, от имени того, кто наткнулся. */
  async function noteForeign(by: JournalActor | undefined): Promise<void> {
    if (foreignRecorded || by === undefined) return;
    await record(entry('personal-key.foreign', by, { state: { after: 'foreign' } }));
    foreignRecorded = true;
  }

  async function requireOpen(): Promise<void> {
    const s = await sealStatus();
    if (!s.initialized) throw new PersonalAbsentError();
    if (s.sealed || !(await ours())) throw new PersonalClosedError();
  }

  return {
    async state(by) {
      const s = await sealStatus();
      if (!s.initialized) return 'absent';
      if (!(await ours())) {
        await noteForeign(by);
        return 'foreign';
      }
      return s.sealed ? 'closed' : 'open';
    },

    async create(by) {
      const s = await sealStatus();
      if (s.initialized) {
        if (await ours()) return { ok: false, error: 'exists' };
        await noteForeign(by);
        return { ok: false, error: 'foreign' };
      }
      // Создание хранилища raft идёт секунды (замер: ~6 с). Оборванное создание потеряло бы код, поэтому срок свой.
      const init = await bao('PUT', 'sys/init', { secret_shares: 1, secret_threshold: 1 }, undefined, INIT_TIMEOUT_MS);
      // Два Мастера одновременно: второй получает 400 «уже создано».
      if (init.status === 400) return { ok: false, error: 'exists' };
      const keys = init.body?.['keys_base64'];
      const root = init.body?.['root_token'];
      if (init.status !== 200 || !Array.isArray(keys) || typeof keys[0] !== 'string' || typeof root !== 'string') fail('создание', init);
      const code = keys[0];
      const unseal = await bao('PUT', 'sys/unseal', { key: code });
      if (unseal.status !== 200 || unseal.body?.['sealed'] !== false) fail('первое открытие', unseal);
      await waitActive();
      const step = async (what: string, method: string, path: string, body?: unknown): Promise<BaoResponse> => {
        const r = await bao(method, path, body, root);
        if (r.status !== 200 && r.status !== 204) fail(what, r);
        return r;
      };
      await step('хранилище ключей личного', 'POST', `sys/mounts/${MOUNT}`, { type: 'transit' });
      await step('политика Системы', 'PUT', `sys/policies/acl/${POLICY}`, { policy: POLICY_TEXT });
      await step('вход Системы', 'POST', 'sys/auth/approle', { type: 'approle' });
      await step('роль Системы', 'POST', `auth/approle/role/${ROLE}`, {
        token_policies: [POLICY],
        token_ttl: '1h',
        token_max_ttl: '4h',
        secret_id_ttl: '0',
        secret_id_num_uses: 0,
      });
      const roleId = data(await step('доступ Системы', 'GET', `auth/approle/role/${ROLE}/role-id`))['role_id'];
      const secretId = data(await step('доступ Системы', 'POST', `auth/approle/role/${ROLE}/secret-id`))['secret_id'];
      if (typeof roleId !== 'string' || typeof secretId !== 'string') throw new KeysUnavailableError('доступ Системы: нет данных');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        for (const [name, value] of [
          [ROLE_ID_SECRET, roleId],
          [SECRET_ID_SECRET, secretId],
        ] as const) {
          await client.query(
            `INSERT INTO "system_secret" ("name", "value") VALUES ($1, $2) ON CONFLICT ("name") DO UPDATE SET "value" = EXCLUDED."value"`,
            [name, value],
          );
        }
        await client.query('DELETE FROM "personal_key_notice"');
        await record(entry('personal-key.created', by, { state: { before: 'absent', after: 'open' } }));
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
      // Корневой доступ больше не нужен никому: отзываем.
      await step('отзыв корневого доступа', 'POST', 'auth/token/revoke-self');
      token = null;
      return { ok: true, code };
    },

    async open(code, by) {
      const s = await sealStatus();
      if (!s.initialized) return { ok: false, error: 'not-created' };
      if (!(await ours())) {
        await noteForeign(by);
        return { ok: false, error: 'foreign' };
      }
      if (!s.sealed) return { ok: true };
      const key = typeof code === 'string' ? code.trim() : '';
      const r = key === '' || key.length > MAX_CODE ? { status: 400, body: null } : await bao('PUT', 'sys/unseal', { key });
      if (r.status === 400) {
        // Неверная доля не должна копиться: сбрасываем начатый ввод.
        await bao('PUT', 'sys/unseal', { reset: true }).catch(() => undefined);
        await record(entry('personal-key.open-failed', by, { state: { before: 'closed', after: 'closed' } }));
        return { ok: false, error: 'wrong-code' };
      }
      if (r.status !== 200 || r.body?.['sealed'] !== false) fail('открытие', r);
      await waitActive();
      token = null;
      await pool.query('DELETE FROM "personal_key_notice"');
      await record(entry('personal-key.opened', by, { state: { before: 'closed', after: 'open' } }));
      return { ok: true };
    },

    async encryptPersonal(personId, bytes) {
      const name = keyName(personId);
      await requireOpen();
      const r = await withToken('POST', `${MOUNT}/encrypt/${name}`, { plaintext: Buffer.from(bytes).toString('base64') });
      const ct = data(r)['ciphertext'];
      if (r.status !== 200 || typeof ct !== 'string') fail('шифрование', r);
      return new Uint8Array(Buffer.from(ct, 'utf8'));
    },

    async decryptPersonal(personId, bytes) {
      const name = keyName(personId);
      await requireOpen();
      const r = await withToken('POST', `${MOUNT}/decrypt/${name}`, { ciphertext: Buffer.from(bytes).toString('utf8') });
      const pt = data(r)['plaintext'];
      if (r.status !== 200 || typeof pt !== 'string') fail('расшифровка', r);
      return new Uint8Array(Buffer.from(pt, 'base64'));
    },

    async deletePersonalKey(personId) {
      const name = keyName(personId);
      await requireOpen();
      const allow = await withToken('POST', `${MOUNT}/keys/${name}/config`, { deletion_allowed: true });
      // Ключа ещё нет — удалять нечего.
      if (allow.status === 400 || allow.status === 404) return;
      if (allow.status !== 200 && allow.status !== 204) fail('удаление ключа', allow);
      const del = await withToken('DELETE', `${MOUNT}/keys/${name}`);
      if (del.status !== 204 && del.status !== 200) fail('удаление ключа', del);
    },

    async claimClosedNotice() {
      const r = await pool.query('INSERT INTO "personal_key_notice" ("single") VALUES (TRUE) ON CONFLICT ("single") DO NOTHING');
      return (r.rowCount ?? 0) === 1;
    },

    async releaseClosedNotice() {
      await pool.query('DELETE FROM "personal_key_notice"');
    },
  };
}
