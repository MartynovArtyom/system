// Файлы, вещи и запросы доступа без экрана (карточка 5.7): адреса, состояние файла, причины отказа.
// Право и проверку решает сервер (5.2, 5.5, 5.8); здесь — только то, что показать.
import { ApiError, getFile, NotSignedIn, type FileState } from './api';
import { skillPath } from './skill-model';

export const THING_PREFIX = '/home/things/';
export const thingPath = (id: string): string => THING_PREFIX + encodeURIComponent(id);
/** Где человек открывает вещь: чат — в чате, скилл — в его карточке (6.56), остальное — на странице вещи. */
export const thingAddress = (thing: { id: string; kind: string }): string =>
  thing.kind === 'chat' ? `/cabinet/comp/chats/${encodeURIComponent(thing.id)}` : thing.kind === 'skill' ? skillPath(thing.id) : thingPath(thing.id);

/** Что браузер показывает сам (тот же список, что VIEWABLE сервера); остальное только скачивается. */
const VIEWABLE: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf', 'text/plain'];
export const canView = (mime: string): boolean => VIEWABLE.includes(mime);

/** Пределы, о которых человек узнаёт словами. Всё прочее, и пойманный файл тоже, — одно «не загрузился» (Т17.24). */
export const ATTACH_ERRORS = ['empty-file', 'too-large', 'too-many-files', 'no-space', 'too-many', 'personal-closed', 'not-created', 'remove-failed', 'not-sent'] as const;
export type AttachError = (typeof ATTACH_ERRORS)[number];
export function uploadFail(err: unknown): AttachError | 'failed' {
  if (!(err instanceof ApiError)) return 'failed';
  if (err.status === 413) return 'too-large';
  if (err.status === 429) return 'too-many';
  if (err.status === 507) return 'no-space';
  if (err.status === 423) return 'personal-closed';
  if (err.status === 400 && err.code === 'empty-file') return 'empty-file';
  if (err.status === 409 && err.code === 'not-created') return 'not-created';
  return 'failed';
}

/** Причины отказа у вещи, доступа к ней и запроса. */
export const THING_ERRORS = ['forbidden', 'not-found', 'too-many', 'recently-denied', 'personal-closed', 'answered', 'failed'] as const;
export type ThingErrorCode = (typeof THING_ERRORS)[number];
export interface ThingFail {
  code: ThingErrorCode;
  /** Когда можно попросить снова (recently-denied). */
  retryAt: string | null;
}
export function thingFail(err: unknown): ThingFail {
  if (!(err instanceof ApiError)) return { code: 'failed', retryAt: null };
  const code = (THING_ERRORS as readonly string[]).includes(err.code) ? (err.code as ThingErrorCode) : 'failed';
  const at = (err.body as { retryAt?: unknown } | undefined)?.retryAt;
  return { code, retryAt: typeof at === 'string' ? at : null };
}

/** Паузы между вопросами «готов ли файл», секунды: сначала часто, дальше раз в полминуты. */
const PAUSES = [1, 1, 2, 3, 5, 8, 13, 21, 30];
export const pauseMs = (attempt: number): number => (PAUSES[Math.min(attempt, PAUSES.length - 1)] ?? 30) * 1000;

/** Следить за файлом, пока он обрабатывается. onState(null) — файла больше нет. Скрытая вкладка сервер не спрашивает. */
export function watchFile(id: string, onState: (state: FileState | null) => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const next = (attempt: number): void => {
    timer = setTimeout(() => {
      if (document.visibilityState === 'hidden') return next(attempt);
      getFile(id).then(
        (file) => {
          if (stopped) return;
          if (file.state === 'processing') next(attempt + 1);
          else onState(file.state);
        },
        (err: unknown) => {
          if (stopped || err instanceof NotSignedIn) return;
          if (err instanceof ApiError && err.status === 404) onState(null);
          else next(attempt + 1);
        },
      );
    }, pauseMs(attempt));
  };
  next(0);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
