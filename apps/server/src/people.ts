// Адреса людей, приглашений и почтового сервиса (карточка 1.4; Т03.04, Т03.07, Т03.09, Т03.13, Т01.13–Т01.15, Т01.19).
// Логика и хранение — в @system/db (People), письмо — @system/mail; здесь только HTTP и право.
// Право приглашать и настраивать почту на этапе 1 есть только у Мастера (ролей с правами нет до этапа 10).
import type { IncomingMessage, ServerResponse } from 'node:http';
import { INVITE_TTL_MS, type Auth, type People, type SignedInUser } from '@system/db';
import { inviteMail, parseMailSettings, sendMail, type MailLanguage } from '@system/mail';
import { RateLimiter, RULES } from './rate-limit.js';
import { HttpError, readJson, requestHeaders, requestOrigin, sendJson, sendResponse, str } from './http.js';

/** Адрес страницы приглашения (Э02): /invite/<код>. Сам код в базе не хранится, только его хеш. */
export const INVITE_PAGE_PREFIX = '/invite/';

/** Адреса этого модуля: их маршруты входа забирают себе, прочие /api/* идут дальше. */
export const PEOPLE_API = ['/api/people', '/api/people/invite', '/api/invite/check', '/api/invite/accept', '/api/mail'] as const;

export function isPeoplePath(path: string): boolean {
  return (PEOPLE_API as readonly string[]).includes(path);
}

export type SendInviteMail = typeof sendMail;

export interface PeopleRoutesOptions {
  readonly auth: Auth;
  readonly people: People;
  readonly clientIp: (req: IncomingMessage) => string;
  readonly now?: () => number;
  /** Отправка письма; подменяется только в тестах. */
  readonly send?: SendInviteMail;
  readonly log?: (message: string) => void;
}

export type PeopleRoute = (req: IncomingMessage, res: ServerResponse, path: string, method: string) => Promise<boolean>;

const INVITE_DAYS = Math.round(INVITE_TTL_MS / (24 * 60 * 60 * 1000));

/**
 * Единственная точка выбора языка письма. Пока — язык интерфейса Мастера из запроса (EN по умолчанию);
 * карточка 1.6 заменит его языком встречи установки здесь же (решение тимлида в #39).
 */
export function inviteLanguage(body: Record<string, unknown>): MailLanguage {
  return str(body['language']) === 'uk' ? 'uk' : 'en';
}

function allow(method: string, allowed: readonly string[]): void {
  if (!allowed.includes(method)) throw new HttpError(405, { error: 'method' }, { Allow: allowed.join(', ') });
}

export function createPeopleRoutes(options: PeopleRoutesOptions): PeopleRoute {
  const { auth, people } = options;
  const send = options.send ?? sendMail;
  const log = options.log ?? ((m: string) => console.error(m));
  const inviteLimit = new RateLimiter(RULES.inviteLink, options.now);
  const sendLimit = new RateLimiter(RULES.invite, options.now);

  /** Только Мастер. Не вошёл — 401, вошёл без права — 403 (Т03.09). */
  async function master(req: IncomingMessage): Promise<SignedInUser> {
    const user = await auth.currentUser(requestHeaders(req));
    if (user === null) throw new HttpError(401, { error: 'signed-out' });
    if (!user.isMaster) throw new HttpError(403, { error: 'forbidden' });
    return user;
  }

  return async (req, res, path, method) => {
    if (path === '/api/people') {
      allow(method, ['GET']);
      await master(req);
      const [list, invitations] = await Promise.all([people.list(), people.pendingInvitations()]);
      sendJson(res, 200, {
        people: list.map((p) => ({ id: p.id, email: p.email, isMaster: p.isMaster, role: p.role })),
        invitations: invitations.map((i) => ({ id: i.id, email: i.email, expiresAt: i.expiresAt.toISOString() })),
      });
      return true;
    }

    if (path === '/api/people/invite') {
      allow(method, ['POST']);
      const body = await readJson(req);
      const user = await master(req);
      if (!sendLimit.take(user.id)) {
        throw new HttpError(429, { error: 'too-many' }, { 'Retry-After': String(sendLimit.retryAfterSeconds(user.id)) });
      }
      const created = await people.createInvitation(str(body['email']), { id: user.id, email: user.email });
      if (!created.ok) throw new HttpError(created.error === 'exists' ? 409 : 400, { error: created.error });
      const link = `${requestOrigin(req)}${INVITE_PAGE_PREFIX}${created.token}`;
      const mail = await people.mailSettingsForSend();
      // Почта не подключена — Мастер видит ссылку и может её скопировать (Т03.13).
      if (mail === null) {
        sendJson(res, 201, { sent: false, link });
        return true;
      }
      const { subject, text } = inviteMail(inviteLanguage(body), link, INVITE_DAYS);
      try {
        // Настройки и ключ читаются при каждом письме: замена ключа работает без перезапуска (Т01.14).
        await send(
          { host: mail.host, port: mail.port, from: mail.from, ...(mail.user !== '' ? { user: mail.user, key: mail.key } : {}) },
          { to: created.email, subject, text },
          mail.ca !== '' ? { ca: mail.ca } : {},
        );
      } catch (err) {
        // Текст ошибки клиента уже очищен от ключа; сама ссылка в журнал не пишется.
        const detail = err instanceof Error ? err.message : String(err);
        log(`почта: письмо-приглашение не ушло: ${detail}`);
        throw new HttpError(502, { error: 'mail-failed', detail });
      }
      sendJson(res, 201, { sent: true });
      return true;
    }

    if (path === '/api/invite/check') {
      allow(method, ['POST']);
      const body = await readJson(req);
      if (!inviteLimit.take(options.clientIp(req))) throw new HttpError(429, { error: 'too-many' });
      const found = await people.lookupInvitation(str(body['token']));
      // Ответ не различает «нет такого кода», «использован», «погашен» и «просрочен»: только valid или нет.
      sendJson(res, 200, found.state === 'valid' ? { valid: true, email: found.email } : { valid: false });
      return true;
    }

    if (path === '/api/invite/accept') {
      allow(method, ['POST']);
      const body = await readJson(req);
      if (!inviteLimit.take(options.clientIp(req))) throw new HttpError(429, { error: 'too-many' });
      const password = str(body['password']);
      const result = await people.acceptInvitation(str(body['token']), password);
      if (!result.ok) throw new HttpError(result.error === 'exists' ? 409 : 400, { error: result.error });
      // Вход тем же путём, что с формы (Better Auth ставит cookie сессии).
      await sendResponse(res, await auth.signIn(result.email, password, requestHeaders(req)));
      return true;
    }

    if (path === '/api/mail') {
      allow(method, ['GET', 'PUT']);
      if (method === 'GET') {
        await master(req);
        // Ключ на экран не отдаётся, только признак, что он сохранён (Т01.14).
        sendJson(res, 200, { settings: await people.mailSettings() });
        return true;
      }
      const body = await readJson(req);
      const user = await master(req);
      const parsed = parseMailSettings(body);
      if (!parsed.ok) throw new HttpError(400, { error: parsed.error });
      const { key, ...rest } = parsed.value;
      if (key === '' && rest.user !== '' && !(await people.mailSettings())?.hasKey) {
        // Имя без ключа и ключа ещё нет — письмо всё равно не уйдёт.
        throw new HttpError(400, { error: 'key-required' });
      }
      await people.saveMailSettings({ ...rest, key }, { id: user.id, email: user.email });
      sendJson(res, 200, { settings: await people.mailSettings() });
      return true;
    }

    return false;
  };
}
