// Текст ошибки хранилища в сообщении о сбое подъёма (карточка 2.25): какой из случаев отказа был — видно,
// секреты вызова (временный ключ в base64 и hex, корневой доступ) — нет. Хранилище подменено fetch: docker не нужен.
import { describe, expect, it } from 'vitest';
import {
  KEYS_ERROR_TEXT_MAX,
  KEYS_RESTORE_ATTEMPTS,
  KeysRestoreFailedError,
  baoFailure,
  restoreKeysSnapshot,
} from './personal-key.js';

const KEY_B64 = 'q83vASNFZ4mrze8BI0VniavN7wEjRWeJq83vASNFZ4k=';
const KEY_HEX = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
const ROOT = 's.TEMPROOTTOKEN0123456789';

type Reply = { status: number; body?: unknown };

function must<T>(v: T | undefined): T {
  if (v === undefined) throw new Error('тест: значения нет');
  return v;
}

/** Хранилище-подделка: на каждый путь — свой ответ; считает вызовы. */
function fakeBao(routes: Record<string, (body: string) => Reply>): { fetch: typeof fetch; calls: (path: string) => number } {
  const count = new Map<string, number>();
  const f = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const path = new URL(String(input)).pathname.replace(/^\/v1\//, '');
    count.set(path, (count.get(path) ?? 0) + 1);
    const route = routes[path];
    if (!route) return new Response('{"errors":[]}', { status: 404 });
    const r = route(typeof init?.body === 'string' ? init.body : '');
    return new Response(r.body === undefined ? '' : JSON.stringify(r.body), { status: r.status });
  }) as typeof fetch;
  return { fetch: f, calls: (path) => count.get(path) ?? 0 };
}

const fresh = (): Record<string, (body: string) => Reply> => {
  let initialized = false;
  return {
    'sys/seal-status': () => ({ status: 200, body: { initialized, sealed: true } }),
    'sys/init': () => {
      initialized = true;
      return { status: 200, body: { keys: [KEY_HEX], keys_base64: [KEY_B64], root_token: ROOT } };
    },
  };
};

async function failure(routes: Record<string, (body: string) => Reply>, extra: { activeTimeoutMs?: number; sealTimeoutMs?: number } = {}): Promise<KeysRestoreFailedError> {
  const bao = fakeBao(routes);
  const err = await restoreKeysSnapshot({ address: 'http://keys.invalid', fetch: bao.fetch, retryDelayMs: 1, ...extra }, new Uint8Array([1]))
    .catch((e: unknown) => e);
  expect(err).toBeInstanceOf(KeysRestoreFailedError);
  return err as KeysRestoreFailedError;
}

describe('текст ошибки хранилища при подъёме из снимка', () => {
  it('открытие: в сообщении код и текст хранилища, переданный ключ вырезан, даже если хранилище вернуло его', async () => {
    let sent = '';
    const err = await failure({
      ...fresh(),
      'sys/unseal': (body) => {
        sent = body;
        return { status: 400, body: { errors: [`Error unsealing: unseal key ${KEY_B64} (hex ${KEY_HEX}) does not match, token ${ROOT}`] } };
      },
    });
    expect(JSON.parse(sent)).toEqual({ key: KEY_B64 });
    expect(err.step).toBe('open');
    expect(err.message).toBe('хранилище ключей не поднято (шаг open): ответ 400: Error unsealing: unseal key *** (hex ***) does not match, token ***');
    for (const secret of [KEY_B64, KEY_HEX, ROOT]) expect(err.message).not.toContain(secret);
  });

  it('ответ без errors — только код, как раньше; повторы те же', async () => {
    const routes = { ...fresh(), 'sys/unseal': () => ({ status: 400 }) };
    const bao = fakeBao(routes);
    const err = await restoreKeysSnapshot({ address: 'http://keys.invalid', fetch: bao.fetch, retryDelayMs: 1 }, new Uint8Array([1])).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KeysRestoreFailedError);
    expect((err as Error).message).toBe('хранилище ключей не поднято (шаг open): ответ 400');
    expect(bao.calls('sys/unseal')).toBe(KEYS_RESTORE_ATTEMPTS);
  });

  it('ожидание ведущего и загрузка: текст хранилища, корневой доступ вырезан', async () => {
    const active = await failure(
      { ...fresh(), 'sys/unseal': () => ({ status: 200, body: { sealed: false } }), 'sys/health': () => ({ status: 503, body: { errors: ['standby'] } }) },
      { activeTimeoutMs: 1 },
    );
    expect(active.step).toBe('active');
    expect(active.message).toContain('ответ 503: standby');

    const load = await failure({
      ...fresh(),
      'sys/unseal': () => ({ status: 200, body: { sealed: false } }),
      'sys/health': () => ({ status: 200, body: {} }),
      'sys/storage/raft/snapshot-force': () => ({ status: 403, body: { errors: [`permission denied for ${ROOT}`] } }),
    });
    expect(load.step).toBe('load');
    expect(load.message).toBe('хранилище ключей не поднято (шаг load): ответ 403: permission denied for ***');
  });

  it('состояние и проверка после загрузки: текст хранилища с пометкой, секреты вырезаны', async () => {
    let initialized = false;
    const state = await failure({
      'sys/seal-status': () => (initialized ? { status: 503, body: { errors: [`sealed check failed ${ROOT}`] } } : { status: 200, body: { initialized, sealed: true } }),
      'sys/init': () => {
        initialized = true;
        return { status: 200, body: { keys: [KEY_HEX], keys_base64: [KEY_B64], root_token: ROOT } };
      },
    });
    expect(state.step).toBe('open');
    expect(state.message).toBe('хранилище ключей не поднято (шаг open): состояние: ответ 503: sealed check failed ***');

    let loads = 0;
    const routes = fresh();
    const after = await failure({
      ...routes,
      // После загрузки хранилище так и не заперлось: чем она кончилась, не узнать, поэтому загрузку не повторяем (2.23).
      'sys/seal-status': (body) => (loads > 0 ? { status: 200, body: { initialized: true, sealed: false } } : must(routes['sys/seal-status'])(body)),
      'sys/unseal': () => ({ status: 200, body: { sealed: false } }),
      'sys/health': () => ({ status: 200, body: {} }),
      'sys/storage/raft/snapshot-force': () => {
        loads += 1;
        return { status: 200, body: {} };
      },
    }, { sealTimeoutMs: 1 });
    expect(after.step).toBe('load');
    expect(after.message).toBe('хранилище ключей не поднято (шаг load): после загрузки: хранилище не заперлось');
    expect(loads).toBe(1);

    let sealed = false;
    const again = fresh();
    const failed = await failure({
      ...again,
      'sys/seal-status': (body) => (sealed ? { status: 503, body: { errors: [`seal check failed ${ROOT}`] } } : must(again['sys/seal-status'])(body)),
      'sys/unseal': () => ({ status: 200, body: { sealed: false } }),
      'sys/health': () => ({ status: 200, body: {} }),
      'sys/storage/raft/snapshot-force': () => {
        sealed = true;
        return { status: 200, body: {} };
      },
    }, { sealTimeoutMs: 1 });
    expect(failed.message).toBe('хранилище ключей не поднято (шаг load): после загрузки: ответ 503: seal check failed ***');
  });

  it('заперлось, но временный ключ подходит: снимок не применён, загрузка повторяется; не подходит — подъём успешен (2.23)', async () => {
    let loads = 0;
    let sealed = true;
    const bao = fakeBao({
      ...fresh(),
      // Первая загрузка не применилась: внутри прежнее хранилище, временный ключ его открывает. Вторая применилась.
      'sys/unseal': () => {
        if (loads >= 2) return { status: 400, body: { errors: ['cipher: message authentication failed'] } };
        sealed = false;
        return { status: 200, body: { sealed: false } };
      },
      'sys/health': () => ({ status: sealed ? 503 : 200, body: {} }),
      'sys/storage/raft/snapshot-force': () => {
        loads += 1;
        sealed = true;
        return { status: 200, body: {} };
      },
    });
    await expect(restoreKeysSnapshot({ address: 'http://keys.invalid', fetch: bao.fetch, retryDelayMs: 1 }, new Uint8Array([1]))).resolves.toBeUndefined();
    expect(loads).toBe(2);
    expect(bao.calls('sys/init')).toBe(1);
  });

  it('создание: секреты из того же ответа вырезаны', async () => {
    const err = await failure({
      'sys/seal-status': () => ({ status: 200, body: { initialized: false, sealed: true } }),
      'sys/init': () => ({ status: 500, body: { errors: [`half-done ${ROOT} ${KEY_HEX}`], keys: [KEY_HEX], root_token: ROOT } }),
    });
    expect(err.step).toBe('create');
    expect(err.message).toBe('хранилище ключей не поднято (шаг create): ответ 500: half-done *** ***');
  });
});

describe('baoFailure', () => {
  it('первая непустая строка errors, управляющие символы — пробел', () => {
    expect(baoFailure({ status: 400, body: { errors: ['', 7, 'line1\nline2\u0000\tend', 'second'] } })).toBe('ответ 400: line1 line2 end');
  });

  it('не длиннее предела; секрет вырезан до обрезки, его начало не остаётся на границе', () => {
    const long = `${'x'.repeat(KEYS_ERROR_TEXT_MAX - 5)}${KEY_B64}tail`;
    const text = baoFailure({ status: 400, body: { errors: [long] } }, [KEY_B64]);
    expect(text).not.toContain(KEY_B64.slice(0, 5));
    const shown = text.replace(/^ответ 400: /, '');
    expect([...shown].length).toBeLessThanOrEqual(KEYS_ERROR_TEXT_MAX);
    expect(shown.endsWith('…')).toBe(true);
  });

  it(`граница ${KEYS_ERROR_TEXT_MAX} знаков: ровно предел — без обрезки, на знак больше — предел вместе с многоточием`, () => {
    const exact = 'я'.repeat(KEYS_ERROR_TEXT_MAX);
    expect(baoFailure({ status: 400, body: { errors: [exact] } })).toBe(`ответ 400: ${exact}`);
    const over = baoFailure({ status: 400, body: { errors: [`${exact}ю`] } }).replace(/^ответ 400: /, '');
    expect([...over]).toHaveLength(KEYS_ERROR_TEXT_MAX);
    expect(over).toBe(`${'я'.repeat(KEYS_ERROR_TEXT_MAX - 1)}…`);
  });

  it('секрет, вложенный в более длинный, не оставляет хвост длинного', () => {
    expect(baoFailure({ status: 400, body: { errors: ['abc-SECRETLONG-z'] } }, ['SECRET', 'SECRETLONG'])).toBe('ответ 400: abc-***-z');
  });

  it('нет тела или errors не массив — только код', () => {
    expect(baoFailure({ status: 502, body: null })).toBe('ответ 502');
    expect(baoFailure({ status: 400, body: { errors: 'oops' } })).toBe('ответ 400');
  });
});
