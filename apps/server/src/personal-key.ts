// Ключ личного (карточка 2.4; договор адресов в #133): состояние, создание, ввод кода и пробное шифрование.
// Логика и хранилище — в @system/db (PersonalKeys, OpenBao за швом); здесь только HTTP, право и предел попыток.
// Только Мастер (роли с правом ввода кода — этап 10): не вошёл — 401, вошёл без права — 403.
// Код уходит наружу ровно один раз — в ответе на создание — и не попадает ни в журнал, ни в логи.
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  KEYS_UNAVAILABLE,
  PERSONAL_ABSENT,
  PERSONAL_CLOSED,
  type JournalActor,
  type PersonalKeys,
} from '@system/db';
import { personalClosedMail, sendMail } from '@system/mail';
import { canOpenSystem, type WhoAmI } from './auth.js';
import { HttpError, readJson } from './http.js';
import { RateLimiter, RULES } from './rate-limit.js';

export const PERSONAL_KEY_API = '/api/system/personal-key';
export const PERSONAL_KEY_OPEN_API = '/api/system/personal-key/open';
export const PERSONAL_KEY_SELFTEST_API = '/api/system/personal-key/selftest';

/** Пробный человек для selftest: его ключ шифрует пробную строку (#133). */
export const SELFTEST_PERSON = '00000000-0000-4000-8000-00000000057f';
const SELFTEST_TEXT = 'selftest: personal key';

export function isPersonalKeyPath(path: string): boolean {
  return path === PERSONAL_KEY_API || path === PERSONAL_KEY_OPEN_API || path === PERSONAL_KEY_SELFTEST_API;
}

function send(res: ServerResponse, status: number, body: unknown, head = false, headers: Record<string, string> = {}): void {
  // no-store: в ответе на создание — код; его не должен сохранить ни браузер, ни прокси.
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(head ? undefined : JSON.stringify(body));
}

const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

export interface PersonalKeyRoutesOptions {
  readonly keys: PersonalKeys | undefined;
  readonly whoAmI: WhoAmI;
  /** Часы для предела попыток (модульные тесты). */
  readonly now?: () => number;
}

export type PersonalKeyHandler = (req: IncomingMessage, res: ServerResponse, path: string, method: string) => Promise<void>;

export function createPersonalKeyRoutes(options: PersonalKeyRoutesOptions): PersonalKeyHandler {
  const { keys, whoAmI } = options;
  // Ввод кода: 5 попыток в минуту на всю установку (#133 п. 8); для тестов не ослабляется.
  const openLimit = new RateLimiter(RULES.personalKeyOpen, options.now);

  return async (req, res, path, method) => {
    const head = method === 'HEAD';
    const user = await whoAmI(req);
    if (!user) return send(res, 401, { error: 'not-signed-in' }, head);
    if (!canOpenSystem(user)) return send(res, 403, { error: 'forbidden' }, head);
    const actor: JournalActor = { id: user.id, email: user.email ?? user.id };
    try {
      if (path === PERSONAL_KEY_API) {
        if (method === 'GET' || head) {
          if (!keys) return send(res, 503, { error: 'keys-unavailable' }, head);
          return send(res, 200, { state: await keys.state(actor) }, head);
        }
        if (method !== 'POST') return send(res, 405, { error: 'method' }, false, { Allow: 'GET, HEAD, POST' });
        await readJson(req);
        if (!keys) return send(res, 503, { error: 'keys-unavailable' });
        const created = await keys.create(actor);
        if (!created.ok) return send(res, 409, { error: created.error });
        return send(res, 201, { code: created.code });
      }
      if (method !== 'POST') return send(res, 405, { error: 'method' }, head, { Allow: 'POST' });
      const body = await readJson(req);
      if (!keys) return send(res, 503, { error: 'keys-unavailable' });
      if (path === PERSONAL_KEY_OPEN_API) {
        if (!openLimit.take('installation')) {
          return send(res, 429, { error: 'too-many' }, false, { 'Retry-After': String(openLimit.retryAfterSeconds('installation')) });
        }
        const code = typeof body['code'] === 'string' ? body['code'] : '';
        const opened = await keys.open(code, actor);
        if (opened.ok) return send(res, 200, { state: 'open' });
        return send(res, opened.error === 'wrong-code' ? 400 : 409, { error: opened.error });
      }
      // selftest: пробная строка шифруется и расшифровывается ключом пробного человека.
      const plain = Buffer.from(SELFTEST_TEXT, 'utf8');
      const back = await keys.decryptPersonal(SELFTEST_PERSON, await keys.encryptPersonal(SELFTEST_PERSON, plain));
      if (!Buffer.from(back).equals(plain)) return send(res, 500, { error: 'selftest-mismatch' });
      return send(res, 200, { ok: true });
    } catch (err) {
      if (err instanceof HttpError) return send(res, err.status, err.body, false, err.headers);
      if (codeOf(err) === PERSONAL_CLOSED) return send(res, 423, { error: 'personal-closed' });
      if (codeOf(err) === PERSONAL_ABSENT) return send(res, 409, { error: 'not-created' });
      if (codeOf(err) === KEYS_UNAVAILABLE) return send(res, 503, { error: 'keys-unavailable' });
      if (codeOf(err) === 'JOURNAL_UNAVAILABLE') return send(res, 503, { error: 'journal-unavailable' });
      throw err;
    }
  };
}

export interface ClosedNoticeOptions {
  readonly keys: PersonalKeys;
  /** Мастер установки: адрес и язык письма; null — Мастера ещё нет. */
  readonly master: () => Promise<{ readonly email: string; readonly language: 'en' | 'uk' } | null>;
  /** Настройки почты для отправки; null — почта не подключена. */
  readonly mail: () => Promise<{ host: string; port: number; from: string; user: string; key: string; ca: string } | null>;
  readonly send: typeof sendMail;
  readonly log?: (message: string) => void;
  /** Сколько ждать, пока хранилище ответит после старта, мс. */
  readonly waitMs?: number;
  readonly retryMs?: number;
}

/**
 * После старта: если личное закрыто и почта подключена — одно письмо Мастеру (#133 п. 9) за одно закрытие.
 * Хранилище может подниматься позже сервера: ждём ответа до срока. Ошибки только в лог, без подробностей письма.
 */
export async function notifyIfPersonalClosed(options: ClosedNoticeOptions): Promise<'sent' | 'not-needed' | 'failed'> {
  const log = options.log ?? ((m: string) => console.error(m));
  const until = Date.now() + (options.waitMs ?? 120_000);
  let state: string;
  for (;;) {
    try {
      state = await options.keys.state();
      break;
    } catch (err) {
      if (codeOf(err) !== KEYS_UNAVAILABLE || Date.now() >= until) {
        log('ключ личного: состояние после старта не узнать, письма не будет');
        return 'failed';
      }
      await new Promise((resolve) => setTimeout(resolve, options.retryMs ?? 2000));
    }
  }
  if (state !== 'closed') return 'not-needed';
  // Мастер, почта и отметка письма — запросы к базе: их отказ не должен ронять сервер на старте (в лог только факт).
  let master: Awaited<ReturnType<ClosedNoticeOptions['master']>>;
  let mail: Awaited<ReturnType<ClosedNoticeOptions['mail']>>;
  try {
    [master, mail] = await Promise.all([options.master(), options.mail()]);
    if (master === null || mail === null) return 'not-needed';
    if (!(await options.keys.claimClosedNotice())) return 'not-needed';
  } catch {
    log('ключ личного: Мастер, почта или отметка письма недоступны, письма не будет');
    return 'failed';
  }
  const { subject, text } = personalClosedMail(master.language);
  try {
    await options.send(
      { host: mail.host, port: mail.port, from: mail.from, ...(mail.user !== '' ? { user: mail.user, key: mail.key } : {}) },
      { to: master.email, subject, text },
      mail.ca !== '' ? { ca: mail.ca } : {},
    );
    return 'sent';
  } catch (err) {
    log(`ключ личного: письмо о закрытом личном не ушло: ${err instanceof Error ? err.message : String(err)}`);
    // Отметку снимаем: письмо за это закрытие ещё не ушло, при следующем старте попробуем снова.
    await options.keys.releaseClosedNotice().catch(() => log('ключ личного: отметку письма снять не удалось'));
    return 'failed';
  }
}
