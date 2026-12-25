// Файлы в чате (карточка 5.7; Т16.11, Т16.12, Т17.08, Т17.14, Т17.24): скрепка и приложенное над полем, файл в сообщении,
// «модель не приняла файл». Метки data-testid — #271 7948843863. Почему файл не загрузился, экран не говорит:
// пойманный проверкой и обычный сбой выглядят одинаково.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { deleteFile, getFile, uploadFile, ApiError, FILE_MAX_BYTES, FILES_PER_MESSAGE, type FilePart, type FileState } from './api';
import { useApp } from './app-context';
import { Link } from './link';
import { fill, sizeText } from './notification-text';
import { signedOut } from './notifications-context';
import { thingPath, uploadFail, watchFile, type AttachError } from './thing-model';

/** Одновременных загрузок: столько же разрешает сервер одному человеку. */
const PARALLEL = 2;

export interface Attachment {
  key: number;
  name: string;
  sizeBytes: number;
  /** id появляется, когда файл принят сервером. */
  id: string | null;
  mime: string;
  state: 'uploading' | FileState;
  /** Сколько отправлено, проценты. */
  progress: number;
  /** Уже стоит в отправленном сообщении (6.48): из поля убирается, из базы — нет. */
  kept?: boolean;
}

export interface Attachments {
  list: Attachment[];
  error: { code: AttachError; name: string } | null;
  uploading: boolean;
  add: (files: readonly File[]) => void;
  remove: (key: number) => void;
  /** Готовое к отправке: принятые сервером, в порядке выбора. */
  ready: FilePart[];
  /** Ушло сообщением — убрать из поля. */
  sent: (ids: readonly string[]) => void;
  /** Поставить в поле файлы без загрузки заново: отправленного сообщения (6.48) или, kept = false, так и не отправленного (6.63). */
  put: (files: readonly FilePart[], kept?: boolean) => void;
  /** Опустошить поле: ушедшее сообщением остаётся, добавленное и не отправленное удаляется. */
  clear: (sent?: readonly string[]) => void;
  /** Сервер не принял файлы сообщения: узнать, какой из них не загрузился. */
  recheck: () => Promise<void>;
}

export function useAttachments(chatId: string): Attachments {
  const [list, setList] = useState<Attachment[]>([]);
  const [error, setError] = useState<Attachments['error']>(null);
  const seq = useRef(0);
  /** Всё, что сейчас в поле: предел числа файлов считается до перерисовки. */
  const held = useRef(new Set<number>());
  const waiting = useRef<{ key: number; file: File }[]>([]);
  const running = useRef(new Map<number, AbortController>());
  const watching = useRef(new Map<number, () => void>());

  useEffect(() => {
    const uploads = running.current;
    const watches = watching.current;
    return () => {
      waiting.current = [];
      for (const c of uploads.values()) c.abort();
      for (const stop of watches.values()) stop();
      watches.clear();
    };
  }, []);

  const patch = useCallback((key: number, change: Partial<Attachment>) => setList((prev) => prev.map((a) => (a.key === key ? { ...a, ...change } : a))), []);
  const drop = useCallback((keys: readonly number[]) => {
    for (const key of keys) {
      watching.current.get(key)?.();
      watching.current.delete(key);
      held.current.delete(key);
    }
    setList((prev) => prev.filter((a) => !keys.includes(a.key)));
  }, []);

  const pump = useCallback((): void => {
    while (running.current.size < PARALLEL) {
      const next = waiting.current.shift();
      if (!next) return;
      const { key, file } = next;
      const abort = new AbortController();
      running.current.set(key, abort);
      uploadFile(chatId, file, (part) => patch(key, { progress: Math.floor(part * 100) }), abort.signal)
        .then(
          (f) => {
            if (abort.signal.aborted) return;
            patch(key, { id: f.id, name: f.name, mime: f.mime, state: f.state, progress: 100 });
            if (f.state === 'processing') watching.current.set(key, watchFile(f.id, (state) => patch(key, { state: state ?? 'failed' })));
          },
          (err: unknown) => {
            if (abort.signal.aborted || signedOut(err)) return;
            const code = uploadFail(err);
            if (code === 'failed') patch(key, { state: 'failed' });
            else {
              drop([key]);
              setError({ code, name: file.name });
            }
          },
        )
        .finally(() => {
          running.current.delete(key);
          pump();
        });
    }
  }, [chatId, patch, drop]);

  const add = useCallback(
    (files: readonly File[]): void => {
      setError(null);
      const fresh: Attachment[] = [];
      for (const file of files) {
        const code: AttachError | null =
          file.size === 0 ? 'empty-file' : file.size > FILE_MAX_BYTES ? 'too-large' : held.current.size >= FILES_PER_MESSAGE ? 'too-many-files' : null;
        if (code) {
          setError({ code, name: file.name });
          continue;
        }
        const key = ++seq.current;
        held.current.add(key);
        fresh.push({ key, name: file.name, sizeBytes: file.size, id: null, mime: '', state: 'uploading', progress: 0 });
        waiting.current.push({ key, file });
      }
      setList((prev) => [...prev, ...fresh]);
      pump();
    },
    [pump],
  );

  const remove = useCallback(
    (key: number): void => {
      setError(null);
      const a = list.find((x) => x.key === key);
      if (!a) return;
      waiting.current = waiting.current.filter((w) => w.key !== key);
      running.current.get(key)?.abort();
      if (a.id === null || a.state === 'failed' || a.kept) return drop([key]);
      // Передумал — в базе лишнего не остаётся. Уже удалён — цель достигнута.
      deleteFile(a.id).then(
        () => drop([key]),
        (err: unknown) => {
          if (signedOut(err)) return;
          if (err instanceof ApiError && err.status === 404) drop([key]);
          else setError({ code: 'remove-failed', name: a.name });
        },
      );
    },
    [list, drop],
  );

  const sent = useCallback(
    (ids: readonly string[]): void => {
      setError(null);
      drop(list.filter((a) => a.id !== null && ids.includes(a.id)).map((a) => a.key));
    },
    [list, drop],
  );

  const put = useCallback(
    (files: readonly FilePart[], kept = true): void => {
      const fresh = files.flatMap((f): Attachment[] => {
        // Удалён или больше не открыт: отправить его нельзя.
        if (f.state === null) return [];
        const key = ++seq.current;
        held.current.add(key);
        if (f.state === 'processing') watching.current.set(key, watchFile(f.fileId, (state) => patch(key, { state: state ?? 'failed' })));
        return [{ key, id: f.fileId, name: f.name, mime: f.mime, sizeBytes: f.sizeBytes, state: f.state ?? 'ready', progress: 100, ...(kept ? { kept } : {}) }];
      });
      setList((prev) => [...prev, ...fresh]);
    },
    [patch],
  );

  const clear = useCallback(
    (gone: readonly string[] = []): void => {
      setError(null);
      const keys = list.map((a) => a.key);
      waiting.current = waiting.current.filter((w) => !keys.includes(w.key));
      for (const a of list) {
        running.current.get(a.key)?.abort();
        if (a.id !== null && !a.kept && a.state !== 'failed' && !gone.includes(a.id)) deleteFile(a.id).catch(signedOut);
      }
      drop(keys);
    },
    [list, drop],
  );

  const recheck = useCallback(async (): Promise<void> => {
    let lost: string | null = null;
    await Promise.all(
      list.map(async (a) => {
        if (a.id === null || a.state === 'failed') return;
        try {
          const f = await getFile(a.id);
          patch(a.key, { state: f.state });
          if (f.state === 'failed') lost ??= a.name;
        } catch (err) {
          if (signedOut(err) || !(err instanceof ApiError && err.status === 404)) return;
          patch(a.key, { state: 'failed' });
          lost ??= a.name;
        }
      }),
    );
    setError({ code: 'not-sent', name: lost ?? list[0]?.name ?? '' });
  }, [list, patch]);

  const ready = list.flatMap((a): FilePart[] =>
    a.id !== null && (a.state === 'ready' || a.state === 'processing')
      ? [{ type: 'file', fileId: a.id, name: a.name, mime: a.mime, sizeBytes: a.sizeBytes, state: a.state }]
      : [],
  );
  return { list, error, uploading: list.some((a) => a.state === 'uploading'), add, remove, ready, sent, put, clear, recheck };
}

/** Приложенное к сообщению до отправки и отказ по пределу. */
export function AttachmentList({ files }: { files: Attachments }): ReactNode {
  const { tr, lang } = useApp();
  return (
    <>
      {files.error && (
        <p role="alert" className="save-error chat-attach-error" data-testid="chat-attach-error" data-error={files.error.code}>
          {fill(lang, `attachError_${files.error.code}`, { name: files.error.name })}
        </p>
      )}
      {files.list.length > 0 && (
        <ul className="chat-attachments" aria-label={tr('attachments')}>
          {files.list.map((a) => (
            <li key={a.key} data-testid="chat-attachment" data-state={a.state} data-id={a.id ?? undefined} data-progress={a.progress}>
              <span className="file-name">{a.name}</span>
              <span className="hint">
                {a.state === 'uploading'
                  ? fill(lang, 'fileUploading', { n: String(a.progress) })
                  : a.state === 'processing'
                    ? tr('fileProcessing')
                    : a.state === 'ready'
                      ? sizeText(a.sizeBytes, lang)
                      : null}
              </span>
              {a.state === 'failed' && <span className="file-failed">{tr('fileFailed')}</span>}
              <button
                type="button"
                className="chat-attachment-remove"
                data-testid="chat-attachment-remove"
                aria-label={fill(lang, 'attachRemove', { name: a.name })}
                onClick={() => files.remove(a.key)}
              >
                ✕
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** Скрепка: выбор файлов, загрузка начинается сразу. */
export function AttachButton({ files }: { files: Attachments }): ReactNode {
  const { tr } = useApp();
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        data-testid="chat-attach-input"
        onChange={(e) => {
          files.add([...(e.target.files ?? [])]);
          // Тот же файл можно выбрать ещё раз.
          e.target.value = '';
        }}
      />
      <button type="button" className="chat-attach" data-testid="chat-attach" aria-label={tr('attach')} title={tr('attach')} onClick={() => input.current?.click()}>
        <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="M20 11.5 12.2 19.3a5 5 0 0 1-7.1-7.1l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.8-7.8" />
        </svg>
      </button>
    </>
  );
}

/** Файл в сообщении: ведёт на страницу файла; пока обрабатывается, состояние перечитывается. */
export function MessageFile({ file }: { file: FilePart }): ReactNode {
  const { tr, lang } = useApp();
  // Сервер до 5.8 состояния не присылает: такой файл готов.
  const given: FileState | null = file.state === undefined ? 'ready' : file.state;
  const [state, setState] = useState(given);
  useEffect(() => setState(given), [given]);
  useEffect(() => (state === 'processing' ? watchFile(file.fileId, setState) : undefined), [file.fileId, state]);
  const open = state === 'ready' || state === 'processing';
  return (
    <li data-testid="chat-message-file" data-id={file.fileId} data-state={state ?? 'gone'}>
      {open ? (
        <Link to={thingPath(file.fileId)} className="file-name">
          {file.name}
        </Link>
      ) : (
        <span className="file-name">{file.name}</span>
      )}{' '}
      {open && <span className="hint">{sizeText(file.sizeBytes, lang)}</span>}
      {state === 'processing' && <span className="hint"> · {tr('fileProcessing')}</span>}
      {open && file.personal && (
        <span className="hint" data-testid="chat-message-file-personal">
          {' '}
          · {tr('filePersonal')}
        </span>
      )}
      {state === 'failed' && (
        <span className="file-failed" data-testid="chat-message-file-failed">
          {tr('fileFailed')}
        </span>
      )}
      {state === null && <span className="hint">{tr('fileGone')}</span>}
    </li>
  );
}

/** Поставщик не принял вложения, и ответ дан без них (5.4). Имени может не быть: сообщение с файлом выше показанного. */
export function FilesNotSent({ ids, names, answered }: { ids: readonly string[]; names: ReadonlyMap<string, string>; answered: boolean }): ReactNode {
  const { tr, lang } = useApp();
  const list = ids.map((id) => names.get(id)).filter((n) => n !== undefined);
  // Файл прежнего сообщения, которого в ленте ещё нет: имени нет, но в счёт он входит.
  if (list.length > 0 && list.length < ids.length) list.push(fill(lang, 'filesNotSentMore', { n: String(ids.length - list.length) }));
  const many = ids.length > 1;
  return (
    <p className="hint file-not-sent" data-testid="chat-message-files-not-sent" data-ids={ids.join(',')}>
      {list.length === 0 ? tr(many ? 'filesNotSentUnnamed' : 'fileNotSentUnnamed') : fill(lang, many ? 'filesNotSent' : 'fileNotSent', { list: list.join(', ') })}
      {answered && ` ${tr(many ? 'filesNotSentAnswered' : 'fileNotSentAnswered')}`}
    </p>
  );
}
