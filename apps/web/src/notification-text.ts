// Тексты уведомлений (карточка 4.2; Т14.02, Т14.04, Т14.06): сервер хранит код события и параметры, фразу на языке
// смотрящего собирает экран. Договор — #245 7944319771 п. 5, решение 7944334934. Незнакомый код не ломает экран.
import type { SystemEvent } from './api';
import { isKey, t, type Key, type Lang } from './i18n';
import { dateTime, usd } from './llm-limits';
import { MODELS_PATH } from './models-path';

const JOURNAL_PATH = '/system/journal';

/** Число у отметки непрочитанного: сервер считает до 100, что значит «100 и больше». */
export const capped = (n: number): string => (n > 99 ? '99+' : String(n));

/** Фраза словаря с подстановкой {слов}. Слова подставляются за один проход: скобки внутри значений не разбираются. */
export function fill(lang: Lang, key: Key, values: Record<string, string>): string {
  return t(lang, key).replace(/\{(\w+)\}/g, (whole, name: string) => (Object.hasOwn(values, name) ? (values[name] as string) : whole));
}

const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const thingTitle = (v: unknown): string | null => (typeof v === 'object' && v !== null ? text((v as { title?: unknown }).title) : null);
const email = (v: unknown): string | null => (typeof v === 'object' && v !== null ? text((v as { email?: unknown }).email) : null);

/** Строка уведомления об ответе агента (центр уведомлений и стол). */
export function answerKey(code: string): Key {
  return code === 'answer.ready' ? 'notificationAnswerReady' : code === 'answer.failed' ? 'notificationAnswerFailed' : 'notificationAnswerOther';
}

/** Ключ с хвостом из параметра события: берётся только если он есть в словаре. */
const known = (prefix: string, v: unknown): Key | null => {
  const key = `${prefix}${typeof v === 'string' ? v : ''}`;
  return isKey(key) ? key : null;
};

/** Размер файла: до килобайта — байты, дальше — КБ и МБ с одним знаком. */
export function sizeText(bytes: number, lang: Lang): string {
  const [key, n]: [Key, number] = bytes < 1024 ? ['sizeB', bytes] : bytes < 1024 * 1024 ? ['sizeKB', bytes / 1024] : ['sizeMB', bytes / 1024 / 1024];
  return fill(lang, key, { n: n.toLocaleString(lang === 'uk' ? 'uk-UA' : 'en-GB', { maximumFractionDigits: 1 }) });
}
const when = (v: unknown, lang: Lang): string => (text(v) ? dateTime(String(v), lang) : '—');

export function eventText(event: SystemEvent, lang: Lang): string {
  const p = event.params;
  const provider = known('llmProvider_', p['provider']);
  const values: Record<string, string> = {
    code: event.code,
    name: text(p['name']) ?? '—',
    provider: provider ? t(lang, provider) : (text(p['provider']) ?? '—'),
    thing: thingTitle(p['thing']) ?? '—',
    person: email(p['from']) ?? email(p['person']) ?? email(p['by']) ?? t(lang, 'eventSomeone'),
    amount: typeof p['amount'] === 'number' ? usd(p['amount']) : '—',
    period: p['period'] === 'day' ? t(lang, 'llmLimitPerDay') : p['period'] === 'month' ? t(lang, 'llmLimitPerMonth') : '',
    resets: when(p['resetsAt'], lang),
    email: text(p['email']) ?? t(lang, 'eventSomeone'),
    at: when(p['at'], lang),
    since: when(p['since'], lang),
    threat: t(lang, known('eventThreat_', p['threat']) ?? 'eventThreatOther'),
    mime: text(p['mime']) ?? '—',
    size: typeof p['sizeBytes'] === 'number' ? sizeText(p['sizeBytes'], lang) : '—',
  };
  const key = eventKey(event);
  if (key === null) return fill(lang, 'eventUnknown', values);
  const main = fill(lang, key, values);
  const entered = event.code === 'security.sign-in-limit' ? text(p['email']) : null;
  return entered ? `${main} ${fill(lang, 'eventSignInEmail', { email: entered })}` : main;
}

function eventKey({ code, params: p }: SystemEvent): Key | null {
  switch (code) {
    case 'chat.notifications-only':
      return 'eventNotificationsOnly';
    case 'llm-access.granted':
      return 'eventAccessGranted';
    case 'llm-access.revoked':
      return p['cause'] === 'connection-deleted' ? 'eventAccessDeleted' : 'eventAccessRevoked';
    case 'llm-key.unavailable':
      return known('eventKey_', p['reason']);
    case 'llm-limit.reached':
      return p['scope'] === 'person' ? 'eventLimitPerson' : 'eventLimitConnection';
    case 'security.sign-in-limit':
      return known('eventSignIn_', p['kind']);
    case 'security.recovery-code':
      return known('eventRecovery_', p['cause']);
    case 'security.file-blocked':
      // Личный файл сервер присылает без имени (Т17.19); слова «личное» достаточно, даже если имя вдруг пришло.
      return p['personal'] === true ? 'eventBlockedPersonal' : text(p['name']) ? 'eventBlocked' : 'eventBlockedNoName';
    case 'security.check-unavailable':
      return known('eventCheck_', p['reason']) ?? 'eventCheckOther';
    case 'access.requested':
      return 'eventAccessRequested';
    case 'access.granted':
      return 'eventThingGranted';
    case 'access.denied':
      return 'eventThingDenied';
    default:
      return null;
  }
}

/** Куда идти с этим событием; null — идти некуда. Журнал открыт не всем, кому приходят уведомления безопасности (5.8). */
export function eventLink(code: string, journalOpen: boolean): { to: string; label: Key } | null {
  if (code.startsWith('llm-')) return { to: MODELS_PATH, label: 'eventLinkModels' };
  if (code.startsWith('security.') && journalOpen) return { to: JOURNAL_PATH, label: 'eventLinkJournal' };
  return null;
}
