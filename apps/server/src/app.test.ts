import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AccessRequests, AgentBase, Auth, Base, Chats, CodeRuns, Database, Files, Memory, Notifications, OpenedJournal, People, Roles, Skills, SkillUse, Tasks, ThingPropertiesStore, ThingTypes, Things, PersonalChats, PersonalFiles, PersonSkills, AgentMemorySettings, Repository } from '@system/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHandler, migrateWithRetry, resolveVersion, startServer } from './app.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';

/** Люди этим тестам не нужны: любой вызов — ошибка. */
const unusedPeople = new Proxy({} as People, {
  get: () => () => Promise.reject(new Error('люди в этом тесте не используются')),
});
const unusedRoles = new Proxy({} as Roles, {
  get: () => () => Promise.reject(new Error('роли в этом тесте не используются')),
});
const unusedThings = new Proxy({} as Things, {
  get: () => () => Promise.reject(new Error('вещи в этом тесте не используются')),
});

/** Подставная база для модульных тестов: настоящая проверяется в packages/db (интеграционные тесты). */
function fakeDb(opts: { failMigrations?: number; ready?: boolean; brokenMigration?: boolean } = {}): Database & { migrations: number; interrupted: number } {
  let left = opts.failMigrations ?? 0;
  const tiles = new Map<string, string[]>();
  const db = {
    migrations: 0,
    interrupted: 0,
    userLanguage: { get: async () => undefined, set: async () => undefined, setIfAbsent: async (_id: string, l: string) => l },
    openAppearance: () => ({ get: async () => undefined, set: async () => undefined }),
    tiles: {
      get: async (id: string) => tiles.get(id),
      set: async (id: string, order: readonly string[]) => {
        tiles.set(id, [...order]);
      },
    },
    async migrate() {
      db.migrations++;
      if (opts.brokenMigration) throw new Error('syntax error at or near "nope"');
      if (left > 0) {
        left--;
        throw Object.assign(new Error('база недоступна: connect ECONNREFUSED'), { code: 'DB_UNAVAILABLE' });
      }
      return [];
    },
    async isReady() {
      return opts.ready ?? true;
    },
    async openJournal(): Promise<OpenedJournal> {
      return {
        record: async () => ({ id: '00000000-0000-4000-8000-000000000001' }),
        list: async () => ({ entries: [], total: 0, page: 1, pageSize: 50 }),
        get: async () => null,
        isReady: async () => true,
        close: async () => undefined,
        removals: { add: async () => new Map(), range: async () => [], last: async () => 0, origin: async () => null },
      };
    },
    async openAuth(): Promise<Auth> {
      return {
        handle: async () => new Response(null, { status: 404 }),
        hasMaster: async () => false,
        createMaster: async () => ({ ok: false, error: 'installed' }),
        installPending: async () => false,
        reissueInstallCode: async () => null,
        confirmInstallCode: async () => undefined,
        redeemRecoveryCode: async () => ({ ok: false }),
        setPasswordWithResetToken: async () => null,
        currentUser: async () => null,
        signIn: async () => new Response(null, { status: 401 }),
        loginProviders: async () => ({ google: false, microsoft: false }),
        loginSettings: async () => ({ totp: false, google: { clientId: '', hasSecret: false }, microsoft: { clientId: '', hasSecret: false } }),
        revokeRecoveryCode: async () => null,
        changeOwnPassword: async () => 'wrong-current',
        setTotpEnabled: async () => undefined,
        setProvider: async () => 'ok' as const,
      };
    },
    openPeople: () => unusedPeople,
    openThings: () => unusedThings,
    openRoles: () => unusedRoles,
    openAccessRequests: () => ({}) as AccessRequests,
    openPersonalKeys: () => {
      throw new Error("ключ личного в этом тесте не нужен");
    },
    openJobs: () => ({
      define: () => undefined,
      start: async () => undefined,
      stop: async () => undefined,
      enqueue: async () => '00000000-0000-4000-8000-000000000002',
      schedule: async () => undefined,
      list: async () => [],
    }),
    openBackups: () => ({
      viewTarget: async () => ({ kind: 'server' as const, hasSecret: false as const }),
      last: async () => null,
      loadTarget: async () => ({ kind: 'server' as const }),
      saveTarget: async () => ({ kind: 'server' as const, hasSecret: false as const }),
      recordResult: async () => undefined,
      dump: async () => undefined,
      viewKeepDays: async () => 10,
      saveKeepDays: async (days: number) => days,
      keepDays: async () => 10,
      lastOk: async () => null,
      okSince: async () => null,
    }),
    openLlmConnections: () => ({
      list: async () => [],
      get: async () => ({ ok: false as const, error: 'not-found' as const }),
      create: async () => ({ ok: false as const, error: 'bad-provider' as const }),
      remove: async () => ({ ok: false as const, error: 'not-found' as const }),
      setDefaultModel: async () => ({ ok: false as const, error: 'not-found' as const }),
      setRole: async () => ({ ok: false as const, error: 'not-found' as const }),
      main: async () => null,
      secret: async () => ({ ok: false as const, error: 'not-found' as const }),
      setLimit: async () => ({ ok: false as const, error: 'not-found' as const }),
      limits: async () => new Map(),
      spendStatus: async () => ({ ok: false as const, error: 'not-found' as const }),
      recordSpend: async () => ({ ok: false as const, error: 'not-found' as const }),
      openSpend: async () => undefined,
      shares: async () => ({ ok: false as const, error: 'not-found' as const }),
      grant: async () => ({ ok: false as const, error: 'not-found' as const }),
      revoke: async () => ({ ok: false as const, error: 'not-found' as const }),
      setPersonLimit: async () => ({ ok: false as const, error: 'not-found' as const }),
    }),
    openSpendRecovery: () => ({ spendLeftovers: async () => [] }),
    // Таблица цен (карточка 3.9): в этом тесте не нужна.
    openLlmPrices: () => ({
      canEdit: async () => false,
      list: async () => [],
      get: async () => null,
      put: async () => ({ ok: false as const, error: 'forbidden' as const }),
      remove: async () => ({ ok: false as const, error: 'forbidden' as const }),
    }),
    // Чаты (карточка 3.4): при старте — только отметка оборванных ответов; остальное в этом тесте не нужно.
    openChats: () =>
      ({
        interruptStreaming: async () => {
          db.interrupted += 1;
          return 0;
        },
      }) as unknown as Chats,
    // Память чата (3.13): открывается при старте, в этом тесте не вызывается.
    openMemory: () => ({}) as unknown as Memory,
    // Узлы задач (6.43): то же.
    openTasks: () => ({}) as unknown as Tasks,
    openSkillUse: () => ({}) as unknown as SkillUse,
    openPersonSkills: () => ({}) as unknown as PersonSkills,
    openAgentMemorySettings: () => ({}) as unknown as AgentMemorySettings,
    openRepository: () => ({}) as unknown as Repository,
    // Уведомления (4.1): открываются при старте, в этом тесте не вызываются.
    openNotifications: () => ({}) as unknown as Notifications,
    // Список стёртого (7.11): при старте переносится, здесь пуст.
    openRemovals: () => ({ carry: async () => 0, last: async () => 0, origin: async () => null, range: async () => [] }),
    // Файлы (5.2): то же.
    openFiles: () => ({ unchecked: async () => [], typeOld: async () => 0 }) as unknown as Files,
    // База знаний (5.6): при старте спрашивает, что не разобрано.
    openBase: () => ({ hasPendingText: async () => false }) as unknown as Base,
    openThingTypes: () => ({}) as unknown as ThingTypes,
    openAgentBase: () => ({}) as unknown as AgentBase,
    openCodeRuns: () => ({}) as unknown as CodeRuns,
    openThingProperties: () => ({}) as unknown as ThingPropertiesStore,
    openSkills: () => ({}) as unknown as Skills,
    openPersonalChats: () => ({}) as unknown as PersonalChats,
    openPersonalFiles: () => ({}) as unknown as PersonalFiles,
    fileIds: async () => [],
    async close() {},
  };
  return db;
}

const quiet = { log: () => undefined, retryMs: 1 };

describe('resolveVersion', () => {
  it('берёт полный хеш из SYSTEM_VERSION', () => {
    expect(resolveVersion({ SYSTEM_VERSION: SHA })).toBe(SHA);
  });

  it('принимает SHA-256 (64 знака)', () => {
    const sha256 = SHA + '0123456789abcdef01234567';
    expect(resolveVersion({ SYSTEM_VERSION: sha256 })).toBe(sha256);
  });

  it.each([
    ['без переменной', undefined],
    ['пустая', '  '],
    ['unknown', 'unknown'],
    ['короткий хеш', SHA.slice(0, 7)],
    ['41 знак', SHA + 'a'],
    ['заглавные буквы', SHA.toUpperCase()],
    ['не hex', 'g'.repeat(40)],
  ])('отказ: %s', (_name, value) => {
    const env = value === undefined ? {} : { SYSTEM_VERSION: value };
    expect(() => resolveVersion(env)).toThrow(/SYSTEM_VERSION/);
  });
});

describe('старт сервера', () => {
  it('без полного хеша в SYSTEM_VERSION не стартует, базу не трогает и порт не открывает', async () => {
    const db = fakeDb();
    await expect(startServer({ PORT: '0', HOST: '127.0.0.1' }, db, quiet)).rejects.toThrow(/SYSTEM_VERSION/);
    await expect(startServer({ SYSTEM_VERSION: 'unknown', PORT: '0', HOST: '127.0.0.1' }, db, quiet)).rejects.toThrow(/SYSTEM_VERSION/);
    expect(db.migrations).toBe(0);
  });

  it('учебный адрес репозитория не из частной сети — не стартует, базу не трогает (карточка 7.1)', async () => {
    const db = fakeDb();
    await expect(startServer({ SYSTEM_VERSION: SHA, REPO_API_URL: 'http://github.example', PORT: '0', HOST: '127.0.0.1' }, db, quiet)).rejects.toThrow(/REPO_API_URL/);
    expect(db.migrations).toBe(0);
  });

  it('с полным хешем применяет миграции, потом слушает и отдаёт эту версию', async () => {
    const db = fakeDb();
    const { server, version } = await startServer({ SYSTEM_VERSION: SHA, PORT: '0', HOST: '127.0.0.1' }, db, quiet);
    try {
      expect(db.migrations).toBe(1);
      // Карточка 3.4: оборванные прошлым запуском ответы отмечаются до приёма запросов.
      expect(db.interrupted).toBe(1);
      expect(version).toBe(SHA);
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/health`);
      expect(await res.json()).toEqual({ status: 'ok', version: SHA });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('миграции не применились до срока — порт не открывается', async () => {
    const db = fakeDb({ failMigrations: 1000 });
    await expect(startServer({ SYSTEM_VERSION: SHA, PORT: '0', HOST: '127.0.0.1' }, db, { ...quiet, dbWaitMs: 20 })).rejects.toThrow(
      /миграции не применены/,
    );
  });
});

describe('migrateWithRetry', () => {
  it('ждёт, пока база поднимется', async () => {
    const db = fakeDb({ failMigrations: 3 });
    await migrateWithRetry(db, { ...quiet, dbWaitMs: 5000 });
    expect(db.migrations).toBe(4);
  });

  it('сломанную миграцию не повторяет: старт завершается с первой попытки', async () => {
    const db = fakeDb({ brokenMigration: true });
    await expect(migrateWithRetry(db, { ...quiet, dbWaitMs: 60_000 })).rejects.toThrow(/миграции не применены: syntax error/);
    expect(db.migrations).toBe(1);
  });
});

describe('HTTP', () => {
  let server: Server;
  let base: string;
  let ready = true;

  beforeAll(async () => {
    server = createServer(createHandler(SHA, async () => ready));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('«/» — не страница версии: ведёт на вход, версии в ответе нет (карточка 1.11)', async () => {
    const res = await fetch(`${base}/`, { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/login');
    expect(await res.text()).not.toContain(SHA);
  });

  it('/health отвечает 200, когда база готова', async () => {
    ready = true;
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok', version: SHA });
  });

  it('/health отвечает 503, когда база недоступна или миграции не применены', async () => {
    ready = false;
    try {
      const res = await fetch(`${base}/health`);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ status: 'unavailable', version: SHA });
      expect((await fetch(`${base}/health`, { method: 'HEAD' })).status).toBe(503);
    } finally {
      ready = true;
    }
  });

  it('/health отвечает 503, если проверка готовности бросила', async () => {
    const s2 = createServer(
      createHandler(SHA, () => Promise.reject(new Error('x'))),
    );
    await new Promise<void>((resolve) => s2.listen(0, '127.0.0.1', resolve));
    try {
      expect((await fetch(`http://127.0.0.1:${(s2.address() as AddressInfo).port}/health`)).status).toBe(503);
    } finally {
      await new Promise<void>((resolve) => s2.close(() => resolve()));
    }
  });

  it('неизвестный путь — 404, чужой метод — 405', async () => {
    expect((await fetch(`${base}/nope`)).status).toBe(404);
    expect((await fetch(`${base}/`, { method: 'POST' })).status).toBe(405);
  });
});
