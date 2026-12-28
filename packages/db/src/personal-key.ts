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

/** Ключа, которым закрыта строка, в хранилище нет: его стёрли (6.138). Само хранилище открыто и отвечает. */
export class KeyGoneError extends KeysUnavailableError {
  constructor() {
    super('расшифровка: ключа нет');
  }
}

/** Хранилище не приняло запрос из-за размера: порции (KEYS_PORTION) этого не допускают, значит, это ошибка в Системе. */
export class KeysRequestTooLargeError extends Error {
  constructor(status: number) {
    super(`хранилище ключей: запрос слишком велик (ответ ${status})`);
  }
}

/** Хранилище личного закрыто, не создано или не отвечает: зашифрованное сейчас не открыть. */
export const vaultShut = (err: unknown): boolean =>
  err instanceof PersonalClosedError || err instanceof PersonalAbsentError || err instanceof KeysUnavailableError;

/**
 * Имена личных файлов (карточка 5.2: file.nameSealed — JSON-строка, закрытая ключом личного автора) одним обращением к
 * хранилищу. Ошибки хранилища — наружу.
 */
export async function openSealedNames(
  keys: Pick<PersonalKeys, 'decryptPersonalMany'> | undefined,
  ownerId: string,
  items: readonly { readonly id: string; readonly sealed: Buffer }[],
): Promise<Map<string, string>> {
  if (items.length === 0) return new Map();
  if (!keys) throw new KeysUnavailableError('не подключено');
  const plain = await keys.decryptPersonalMany(ownerId, items.map((x) => new Uint8Array(x.sealed)));
  return new Map(items.map((x, i) => [x.id, String(JSON.parse(Buffer.from(plain[i] as Uint8Array).toString('utf8')))]));
}

export type CreateResult = { readonly ok: true; readonly code: string } | { readonly ok: false; readonly error: 'exists' | 'foreign' };
export type OpenResult = { readonly ok: true } | { readonly ok: false; readonly error: 'wrong-code' | 'not-created' | 'foreign' };

/**
 * Почему снимок хранилища не вошёл в копию (карточка 2.13). closed — личное закрыто до ввода кода; foreign — хранилище
 * не Системы; old-policy — код создан до 2.13, у доступа Системы нет права на снимок (решение тимлида #154 7896680325);
 * unavailable — хранилище не ответило.
 */
export const KEYS_SKIP_REASONS = ['closed', 'foreign', 'old-policy', 'unavailable'] as const;
export type KeysSkipReason = (typeof KEYS_SKIP_REASONS)[number];

/** Снимок хранилища для копии: вошёл (байты зашифрованы ключом хранилища), не нужен (кода нет) или пропущен с причиной. */
export type KeysSnapshot =
  | { readonly state: 'included'; readonly bytes: Uint8Array }
  | { readonly state: 'none' }
  | { readonly state: 'skipped'; readonly reason: KeysSkipReason };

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
  /** Расшифровать строку этого человека: каким ключом она закрыта, говорит начало шифротекста (sealedWith). */
  decryptPersonal(personId: string, bytes: Uint8Array): Promise<Uint8Array>;
  /** Расшифровать несколько одним запросом к хранилищу (страница чата, карточка 3.1); порядок ответа — порядок входа. */
  decryptPersonalMany(personId: string, items: readonly Uint8Array[]): Promise<Uint8Array[]>;
  /** Удалить ключ человека безвозвратно: зашифрованное им больше не расшифровать (основа для этапа 11). */
  deletePersonalKey(personId: string): Promise<void>;
  /** Письмо «личное закрыто» после старта: true — ещё не отправлено за это закрытие; отметка ставится сразу. */
  claimClosedNotice(): Promise<boolean>;
  /** Снять отметку письма: письмо не ушло, при следующем старте его пробуют снова. */
  releaseClosedNotice(): Promise<void>;
  /** Снимок хранилища для резервной копии (штатная операция raft). Не бросает из-за состояния хранилища: причина в ответе. */
  snapshot(signal?: AbortSignal): Promise<KeysSnapshot>;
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
const SNAPSHOT_PATH = 'sys/storage/raft/snapshot';
/** Только свои операции: шифровать (ключ создаётся при первом шифровании), расшифровать, разрешить и выполнить удаление. */
const POLICY_TEXT = [
  `path "${MOUNT}/encrypt/+" { capabilities = ["create", "update"] }`,
  `path "${MOUNT}/decrypt/+" { capabilities = ["update"] }`,
  `path "${MOUNT}/keys/+/config" {`,
  '  capabilities = ["update"]',
  '  allowed_parameters = { "deletion_allowed" = [true] }',
  '}',
  `path "${MOUNT}/keys/+" { capabilities = ["delete"] }`,
  // Снимок хранилища для резервной копии (карточка 2.13): только чтение одного пути, проверено на OpenBao 2.7.1.
  `path "${SNAPSHOT_PATH}" { capabilities = ["read"] }`,
].join('\n');

/** Срок создания хранилища и выбора ведущего после открытия, мс. */
const INIT_TIMEOUT_MS = 60_000;

/** Срок снятия и загрузки снимка, мс: снимок — весь raft хранилища. */
const SNAPSHOT_TIMEOUT_MS = 120_000;

/**
 * Порции запросов к хранилищу (карточка 2.26, #275). Пределы — выбор исполнителя с запасом, по замеру на образе и
 * памяти из docker-compose.yml. В одном запросе хранилище принимает не больше 499 штук. Штука больше порции (сообщение
 * до 4 МБ) идёт одна.
 */
export const KEYS_PORTION = {
  /** Штук в одном запросе. */
  items: 200,
  /** Байтов шифротекста в одном запросе. */
  bytes: 2 * 1024 * 1024,
  /** Байтов во всех запросах с содержимым, которые идут сразу, на весь сервер. */
  inFlight: 6 * 1024 * 1024,
  /** Порций одного вызова сразу: длинный набор не занимает всю очередь. */
  parallel: 2,
} as const;

/** Разложить по порциям, сохранив порядок: [начало, конец) в sizes. */
export function keysPortions(sizes: readonly number[]): { from: number; to: number; bytes: number }[] {
  const out: { from: number; to: number; bytes: number }[] = [];
  let from = 0;
  let bytes = 0;
  for (const [i, size] of sizes.entries()) {
    if (i > from && (i - from >= KEYS_PORTION.items || bytes + size > KEYS_PORTION.bytes)) {
      out.push({ from, to: i, bytes });
      from = i;
      bytes = 0;
    }
    bytes += size;
  }
  if (sizes.length > from) out.push({ from, to: sizes.length, bytes });
  return out;
}

/** Очередь по весу: сразу идёт не больше limit; что больше limit само по себе — идёт одно. По порядку прихода. */
export function weightGate(limit: number): <T>(weight: number, work: () => Promise<T>) => Promise<T> {
  let used = 0;
  const waiting: { weight: number; go: () => void }[] = [];
  const next = (): void => {
    for (let head = waiting[0]; head !== undefined && (used === 0 || used + head.weight <= limit); head = waiting[0]) {
      waiting.shift();
      used += head.weight;
      head.go();
    }
  };
  return async (weight, work) => {
    await new Promise<void>((go) => {
      waiting.push({ weight, go });
      next();
    });
    try {
      return await work();
    } finally {
      used -= weight;
      next();
    }
  };
}

/** Код — ключ хранилища в base64: 32 байта. Больше этого не принимаем вовсе. */
const MAX_CODE = 200;

function keyName(personId: string): string {
  if (!isUuid(personId)) throw new Error('ключ личного: personId не UUID');
  return `p-${personId.toLowerCase()}`;
}

/**
 * Общий ключ того, что открыто другим (карточка 6.138, Т19.01): открытое читается и тогда, когда ключ автора стёрт. Имя не
 * начинается с `p-`, поэтому с ключом человека не совпадёт и `deletePersonalKey` до него не дотянется.
 */
const OPENED_KEY = 'opened';
/** Шифротекст хранилища как есть — ключ человека; с отметкой впереди — общий ключ. */
const PERSONAL_FORM = /^vault:v[0-9]+:/;
/** Закрыто ли ключом человека, а не общим. */
export const isPersonalForm = (bytes: Uint8Array): boolean => PERSONAL_FORM.test(Buffer.from(bytes).toString('utf8'));
const OPENED_FORM = /^opened:(?=vault:v[0-9]+:)/;

/**
 * Каким ключом закрыта строка и что отдать хранилищу. Другой вид — ошибка: второй ключ после отказа первого не пробуется.
 * Общий ключ один на всех, поэтому его шифротекст привязан к владельцу строки (associated_data): переставленный к другому
 * человеку, он не расшифруется.
 */
function sealedWith(personId: string, bytes: Uint8Array): { key: string; item: { ciphertext: string; associated_data?: string } } {
  const own = keyName(personId);
  const text = Buffer.from(bytes).toString('utf8');
  if (PERSONAL_FORM.test(text)) return { key: own, item: { ciphertext: text } };
  if (!OPENED_FORM.test(text)) throw new KeysUnavailableError('расшифровка: неизвестный вид шифротекста');
  return { key: OPENED_KEY, item: { ciphertext: text.replace(OPENED_FORM, ''), associated_data: Buffer.from(personId.toLowerCase(), 'utf8').toString('base64') } };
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
  const inFlight = weightGate(KEYS_PORTION.inFlight);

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

  /** Хранилище отказало из-за размера запроса: это ошибка Системы, а не «хранилище недоступно». */
  function refuseSize(r: BaoResponse): void {
    const errors = r.body?.['errors'];
    const text = Array.isArray(errors) ? errors.join(' ') : '';
    if (r.status === 413 || (r.status === 400 && /too large|high complexity/i.test(text))) throw new KeysRequestTooLargeError(r.status);
  }

  /** Отказ расшифровки: ключа с этим именем в хранилище больше нет. */
  function refuseGone(r: BaoResponse): void {
    const errors = r.body?.['errors'];
    if (r.status === 400 && Array.isArray(errors) && errors.some((e) => typeof e === 'string' && /encryption key not found/i.test(e))) throw new KeyGoneError();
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
      const plaintext = Buffer.from(bytes).toString('base64');
      const r = await inFlight(plaintext.length, () => withToken('POST', `${MOUNT}/encrypt/${name}`, { plaintext }));
      refuseSize(r);
      const ct = data(r)['ciphertext'];
      if (r.status !== 200 || typeof ct !== 'string') fail('шифрование', r);
      return new Uint8Array(Buffer.from(ct, 'utf8'));
    },

    async decryptPersonal(personId, bytes) {
      const { key, item } = sealedWith(personId, bytes);
      await requireOpen();
      const r = await inFlight(bytes.length, () => withToken('POST', `${MOUNT}/decrypt/${key}`, item));
      refuseSize(r);
      refuseGone(r);
      const pt = data(r)['plaintext'];
      if (r.status !== 200 || typeof pt !== 'string') fail('расшифровка', r);
      return new Uint8Array(Buffer.from(pt, 'base64'));
    },

    async decryptPersonalMany(personId, items) {
      if (items.length === 0) return [];
      const sealed = items.map((x) => sealedWith(personId, x));
      await requireOpen();
      // Один запрос — один ключ: у каждого свои порции, места в ответе прежние.
      const portions = [...new Set(sealed.map((x) => x.key))].flatMap((key) => {
        const at = [...sealed.keys()].filter((i) => sealed[i]?.key === key);
        return keysPortions(at.map((i) => (items[i] as Uint8Array).length)).map(({ from, to, bytes }) => ({ key, at: at.slice(from, to), bytes }));
      });
      const out: Uint8Array[] = new Array<Uint8Array>(items.length);
      let next = 0;
      let failed = false;
      const work = async (): Promise<void> => {
        for (let p = portions[next++]; p !== undefined && !failed; p = portions[next++]) {
          const { key, at, bytes } = p;
          try {
            const r = await inFlight(bytes, () =>
              withToken('POST', `${MOUNT}/decrypt/${key}`, {
                batch_input: at.map((i) => sealed[i]?.item),
              }),
            );
            refuseSize(r);
            refuseGone(r);
            const results = data(r)['batch_results'];
            if (r.status !== 200 || !Array.isArray(results) || results.length !== at.length) fail('расшифровка', r);
            for (const [i, item] of (results as unknown[]).entries()) {
              const pt = (item as { plaintext?: unknown } | null)?.plaintext;
              const err = (item as { error?: unknown } | null)?.error;
              if (typeof pt !== 'string' || (typeof err === 'string' && err !== '')) fail('расшифровка', r);
              out[at[i] as number] = new Uint8Array(Buffer.from(pt, 'base64'));
            }
          } catch (err) {
            failed = true;
            throw err;
          }
        }
      };
      await Promise.all(Array.from({ length: KEYS_PORTION.parallel }, work));
      return out;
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

    async snapshot(signal) {
      const skipped = (reason: KeysSkipReason): KeysSnapshot => ({ state: 'skipped', reason });
      try {
        const s = await sealStatus();
        if (!s.initialized) return { state: 'none' };
        if (!(await ours())) return skipped('foreign');
        if (s.sealed) return skipped('closed');
        for (let attempt = 0; ; attempt += 1) {
          const t = token ?? (await login());
          let res: Response;
          try {
            const limit = AbortSignal.timeout(SNAPSHOT_TIMEOUT_MS);
            res = await doFetch(`${base}/v1/${SNAPSHOT_PATH}`, {
              method: 'GET',
              headers: { 'X-Vault-Token': t },
              signal: signal ? AbortSignal.any([signal, limit]) : limit,
            });
          } catch {
            if (signal?.aborted) throw signal.reason;
            return skipped('unavailable');
          }
          if (res.status === 200) return { state: 'included', bytes: new Uint8Array(await res.arrayBuffer()) };
          await res.body?.cancel().catch(() => undefined);
          if (res.status === 503) return skipped('closed');
          // 403 после свежего входа — у доступа Системы нет права на снимок: код создан до карточки 2.13.
          if (res.status === 403 && attempt === 0) {
            token = null;
            continue;
          }
          return skipped(res.status === 403 ? 'old-policy' : 'unavailable');
        }
      } catch (err) {
        if (err instanceof PersonalClosedError) return skipped('closed');
        if (err instanceof KeysUnavailableError) return skipped('unavailable');
        throw err;
      }
    },
  };
}

/** Хранилище ключей не пустое: снимок в него не поднимается (restore — код выхода 4). */
export class KeysNotEmptyError extends Error {
  readonly code = 'KEYS_NOT_EMPTY';
  constructor() {
    super('хранилище ключей уже создано');
  }
}

/** Адрес хранилища и fetch для подъёма из копии (команда restore, без базы и журнала). */
export interface KeysRestoreOptions {
  readonly address: string;
  readonly fetch?: typeof fetch;
}

async function rawBao(
  options: KeysRestoreOptions,
  method: string,
  path: string,
  body?: { json: unknown } | { bytes: Uint8Array },
  auth?: string,
  limitMs = 10_000,
): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const doFetch = options.fetch ?? fetch;
  let res: Response;
  try {
    const headers: Record<string, string> = auth ? { 'X-Vault-Token': auth } : {};
    let payload: string | Uint8Array | undefined;
    if (body && 'json' in body) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body.json);
    } else if (body) {
      headers['Content-Type'] = 'application/octet-stream';
      payload = body.bytes;
    }
    res = await doFetch(`${options.address.replace(/\/+$/, '')}/v1/${path}`, {
      method,
      headers,
      ...(payload !== undefined ? { body: payload } : {}),
      signal: AbortSignal.timeout(limitMs),
    });
  } catch {
    throw new KeysUnavailableError('не отвечает');
  }
  const text = await res.text().catch(() => '');
  try {
    const v: unknown = text === '' ? null : JSON.parse(text);
    return { status: res.status, body: v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : null };
  } catch {
    return { status: res.status, body: null };
  }
}

/** Создано ли хранилище ключей (для restore: проверка до подъёма базы). Не отвечает — KeysUnavailableError. */
export async function keysInitialized(options: KeysRestoreOptions): Promise<boolean> {
  const r = await rawBao(options, 'GET', 'sys/seal-status');
  if (r.status !== 200 || typeof r.body?.['initialized'] !== 'boolean') throw new KeysUnavailableError(`состояние: ответ ${r.status}`);
  return r.body['initialized'];
}

/** Сколько символов текста ошибки хранилища попадает в сообщение о сбое подъёма. */
export const KEYS_ERROR_TEXT_MAX = 200;

/**
 * Код ответа и первая строка errors из ответа хранилища для сообщения о сбое подъёма (карточка 2.25): по нему видно,
 * какой из случаев отказа был. Секреты вызова (временный ключ в base64 и hex, корневой доступ) вырезаются до обрезки, управляющие
 * символы заменяются пробелом, длина — не больше KEYS_ERROR_TEXT_MAX.
 */
export function baoFailure(r: { status: number; body: Record<string, unknown> | null }, secrets: readonly string[] = []): string {
  const errors = r.body?.['errors'];
  const first = Array.isArray(errors) ? errors.find((e): e is string => typeof e === 'string' && e.trim() !== '') : undefined;
  if (first === undefined) return `ответ ${r.status}`;
  let text = first;
  // Длинные первыми: короткий секрет внутри длинного не оставит хвост длинного.
  for (const secret of [...secrets].sort((x, y) => y.length - x.length)) if (secret !== '') text = text.split(secret).join('***');
  text = [...text].map((c) => (c.charCodeAt(0) < 0x20 || c === '\u007f' ? ' ' : c)).join('').replace(/ {2,}/g, ' ').trim();
  const chars = [...text];
  // Вместе с многоточием — не длиннее предела.
  if (chars.length > KEYS_ERROR_TEXT_MAX) text = `${chars.slice(0, KEYS_ERROR_TEXT_MAX - 1).join('')}…`;
  return `ответ ${r.status}: ${text}`;
}

/**
 * Хранилище ключей создано временным ключом, но снимок в него не загрузился и после повторов (#154, 7897169446):
 * временный ключ потерян вместе с вызовом, хранилище остаётся созданным и непустым. Команда restore — код выхода 5.
 */
export class KeysRestoreFailedError extends Error {
  readonly code = 'KEYS_RESTORE_FAILED';
  constructor(readonly step: 'create' | 'open' | 'active' | 'load', detail: string) {
    super(`хранилище ключей не поднято (шаг ${step}): ${detail}`);
  }
}

/** Сколько раз пробовать открыть временным ключом, дождаться ведущего и загрузить снимок, пока ключ в памяти. */
export const KEYS_RESTORE_ATTEMPTS = 3;

/** Снимок принят, но чем кончилось, не узнать: повтор открыл бы временным ключом, возможно, уже поднятое хранилище. */
class LoadUnknownError extends KeysRestoreFailedError {
  constructor(detail: string) {
    super('load', `после загрузки: ${detail}`);
  }
}

/**
 * Дождаться конца принятой загрузки (#264): true — снимок применён, хранилище заперто прежним кодом личного; false —
 * заперлось из-за сбоя, внутри прежнее (его открывает временный ключ). Не заперлось за срок — LoadUnknownError.
 */
async function snapshotApplied(options: KeysRestoreOptions & { readonly sealTimeoutMs?: number }, tempKey: string, secrets: readonly string[]): Promise<boolean> {
  const until = Date.now() + (options.sealTimeoutMs ?? INIT_TIMEOUT_MS);
  let seen: string;
  for (;;) {
    try {
      const s = await rawBao(options, 'GET', 'sys/seal-status');
      if (s.status === 200 && s.body?.['initialized'] === true && s.body['sealed'] === true) {
        const opened = await rawBao(options, 'PUT', 'sys/unseal', { json: { key: tempKey } });
        if (opened.status === 400) return true;
        if (opened.status === 200 && opened.body?.['sealed'] === false) return false;
        seen = baoFailure(opened, secrets);
      } else seen = s.status === 200 ? 'хранилище не заперлось' : baoFailure(s, secrets);
    } catch (err) {
      seen = err instanceof Error ? err.message : String(err);
    }
    if (Date.now() >= until) throw new LoadUnknownError(seen);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/**
 * Поднять хранилище ключей из снимка копии (карточка 2.13, п. 6). Только в пустое: создаётся временным ключом,
 * снимок загружается штатным принудительным восстановлением raft. Временный ключ и корневой доступ живут только
 * в памяти этого вызова: после загрузки хранилище заперто прежним кодом личного, временный доступ недействителен.
 * Сбой после создания — до KEYS_RESTORE_ATTEMPTS попыток открыть, дождаться и загрузить, затем KeysRestoreFailedError.
 *
 * Хранилище отвечает «принято» на загрузку раньше, чем её применит, и какое-то время после ответа ещё «открыто»
 * (карточка 2.23, #264): это не сбой, ждём «заперто». Заперто оно и тогда, когда применить снимок не вышло, —
 * различает временный ключ: к поднятому снимку он не подходит.
 */
export async function restoreKeysSnapshot(
  options: KeysRestoreOptions & { readonly activeTimeoutMs?: number; readonly retryDelayMs?: number; readonly sealTimeoutMs?: number },
  bytes: Uint8Array,
): Promise<void> {
  if (await keysInitialized(options)) throw new KeysNotEmptyError();
  let init: Awaited<ReturnType<typeof rawBao>>;
  try {
    init = await rawBao(options, 'PUT', 'sys/init', { json: { secret_shares: 1, secret_threshold: 1 } }, undefined, INIT_TIMEOUT_MS);
  } catch {
    // Ответ не дошёл: создано ли хранилище, неизвестно — временного ключа нет, путь один: пустой том и заново.
    throw new KeysRestoreFailedError('create', 'хранилище не ответило на создание');
  }
  if (init.status === 400) throw new KeysNotEmptyError();
  const keys = init.body?.['keys_base64'];
  const root = init.body?.['root_token'];
  // Всё секретное из ответа на создание (ключ в base64 и hex, корневой доступ) не попадает в текст ошибок подъёма.
  const secrets = [keys, init.body?.['keys'], root]
    .flatMap((v) => (Array.isArray(v) ? (v as unknown[]) : [v]))
    .filter((v): v is string => typeof v === 'string' && v !== '');
  if (init.status !== 200 || !Array.isArray(keys) || typeof keys[0] !== 'string' || typeof root !== 'string') {
    throw new KeysRestoreFailedError('create', baoFailure(init, secrets));
  }
  const tempKey = keys[0];
  const activeLimit = options.activeTimeoutMs ?? INIT_TIMEOUT_MS;
  let last = new KeysRestoreFailedError('load', 'не начато');
  for (let attempt = 1; attempt <= KEYS_RESTORE_ATTEMPTS; attempt += 1) {
    let step: KeysRestoreFailedError['step'] = 'open';
    try {
      const status = await rawBao(options, 'GET', 'sys/seal-status');
      if (status.status !== 200) throw new KeysRestoreFailedError('open', `состояние: ${baoFailure(status, secrets)}`);
      if (status.body?.['sealed'] !== false) {
        const unseal = await rawBao(options, 'PUT', 'sys/unseal', { json: { key: tempKey } });
        if (unseal.status !== 200 || unseal.body?.['sealed'] !== false) throw new KeysRestoreFailedError('open', baoFailure(unseal, secrets));
      }
      step = 'active';
      const until = Date.now() + activeLimit;
      for (;;) {
        const h = await rawBao(options, 'GET', 'sys/health');
        if (h.status === 200) break;
        if (Date.now() >= until) throw new KeysRestoreFailedError('active', baoFailure(h, secrets));
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      step = 'load';
      const load = await rawBao(options, 'POST', `${SNAPSHOT_PATH}-force`, { bytes }, root, SNAPSHOT_TIMEOUT_MS);
      if (load.status !== 204 && load.status !== 200) throw new KeysRestoreFailedError('load', baoFailure(load, secrets));
      if (await snapshotApplied(options, tempKey, secrets)) return;
      throw new KeysRestoreFailedError('load', 'хранилище не применило снимок');
    } catch (err) {
      last = err instanceof KeysRestoreFailedError ? err : new KeysRestoreFailedError(step, err instanceof Error ? err.message : String(err));
      if (err instanceof LoadUnknownError) throw last;
      if (attempt < KEYS_RESTORE_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, options.retryDelayMs ?? 1000));
    }
  }
  throw last;
}
