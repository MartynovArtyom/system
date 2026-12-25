// Файлы на сервере (карточка 5.2, договор #250 7944301976, уточнения 7944461665): шифр кусками, хранилище, тип по
// содержимому, адреса, содержимое для модели, уборка. Шов подменён: права и журнал проверяются в packages/db.
import { ATTACH_LIMITS } from './attachments.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PersonalClosedError, FILE_LIMITS, type FileAccess, type FilePart, type FileResult, type FileText, type FileTextInfo, type Files, type JournalActor, type StoredFile, type UncheckedFile, type UploadPlace, type UploadTicket, type OriginAnswer } from '@system/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHandler } from './app.js';
import { CHUNK, openBytes, sealBytes, sealedSize } from './file-cipher.js';
import { folderFileStore, type FileStore } from './file-store.js';
import { typeDetector } from './file-type.js';
import { folderQuarantine } from './upload-quarantine.js';
import { cleanupFiles, createChatFiles, createFileRoutes, disposition, isFilesPath, UPLOAD_LIMITS } from './files.js';
import { stubWhoAmI } from './whoami-stub.test.js';

const NO_MEMORY = { openFile: async () => null };
const SHA = '0123456789abcdef0123456789abcdef01234567';

async function* from(...chunks: Uint8Array[]): AsyncGenerator<Uint8Array> {
  for (const c of chunks) yield c;
}
async function all(it: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const out: Uint8Array[] = [];
  for await (const c of it) out.push(c);
  return Buffer.concat(out);
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'files-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('шифр байтов личного файла', () => {
  const key = randomBytes(32);
  const id = randomUUID();

  it.each([[0], [1], [CHUNK - 1], [CHUNK], [CHUNK + 1], [2 * CHUNK], [2 * CHUNK + 77]])('туда и обратно: %i байт, размер на диске известен заранее', async (n) => {
    const plain = randomBytes(n);
    // Куски входа не совпадают с кусками шифра.
    const sealed = await all(sealBytes(from(plain.subarray(0, Math.floor(n / 3)), plain.subarray(Math.floor(n / 3))), key, id));
    expect(sealed).toHaveLength(sealedSize(n));
    expect((await all(openBytes(from(sealed), key, id))).equals(plain)).toBe(true);
  });

  it('подмена, перестановка, обрез, чужой id и чужой ключ — ошибка', async () => {
    const plain = randomBytes(2 * CHUNK + 10);
    const sealed = await all(sealBytes(from(plain), key, id));
    const block = CHUNK + 16;
    const flipped = Buffer.from(sealed);
    flipped[block + 5] = (flipped[block + 5] ?? 0) ^ 1;
    const swapped = Buffer.concat([sealed.subarray(block, 2 * block), sealed.subarray(0, block), sealed.subarray(2 * block)]);
    await expect(all(openBytes(from(flipped), key, id))).rejects.toThrow();
    await expect(all(openBytes(from(swapped), key, id))).rejects.toThrow();
    // Обрез ровно по границе куска: последний оставшийся кусок не помечен последним.
    await expect(all(openBytes(from(sealed.subarray(0, 2 * block)), key, id))).rejects.toThrow();
    await expect(all(openBytes(from(sealed.subarray(0, 7)), key, id))).rejects.toThrow();
    await expect(all(openBytes(from(sealed), key, randomUUID()))).rejects.toThrow();
    await expect(all(openBytes(from(sealed), randomBytes(32), id))).rejects.toThrow();
  });
});

describe('хранилище файлов', () => {
  it('файл лежит под id, читается, перечисляется, удаляется; папка создаётся при первой записи', async () => {
    const root = join(dir, 'нет', 'files');
    const store = folderFileStore(root);
    expect(await store.list()).toEqual([]);
    expect(await store.freeBytes()).toBeGreaterThan(0);
    const id = randomUUID();
    await store.put(id, from(Buffer.from('при'), Buffer.from('вет')));
    expect(store.pathOf(id)).toBe(join(root, id.slice(0, 2), id));
    expect((await stat(store.pathOf(id))).mode & 0o777).toBe(0o600);
    expect((await stat(root)).mode & 0o777).toBe(0o700);
    expect(await store.size(id)).toBe(12);
    expect((await all(store.read(id))).toString()).toBe('привет');
    expect((await store.list()).map((b) => b.id)).toEqual([id]);
    await store.remove(id);
    expect(await store.size(id)).toBeNull();
    await store.remove(id);
  });

  it('обрыв записи не оставляет ни файла, ни недописанного', async () => {
    const store = folderFileStore(dir);
    const id = randomUUID();
    await expect(
      store.put(
        id,
        (async function* () {
          yield Buffer.from('начало');
          throw new Error('обрыв');
        })(),
      ),
    ).rejects.toThrow('обрыв');
    expect(await store.size(id)).toBeNull();
    expect(await readdir(join(dir, '.tmp'))).toEqual([]);
  });

  it('путь — только из UUID', async () => {
    const store = folderFileStore(dir);
    expect(() => store.pathOf('../../etc/passwd')).toThrow();
    await expect(store.size('..')).rejects.toThrow();
  });
});

describe('тип по содержимому', () => {
  const typeOf = (...chunks: Buffer[]): string => {
    const d = typeDetector();
    for (const c of chunks) d.feed(c);
    return d.type();
  };
  const euro = Buffer.from('цена €');

  it.each<[string, Buffer[], string]>([
    ['PNG', [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])], 'image/png'],
    ['PNG по байту', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].map((b) => Buffer.from([b])), 'image/png'],
    ['JPEG', [Buffer.from([0xff, 0xd8, 0xff, 0xe0])], 'image/jpeg'],
    ['PDF', [Buffer.from('%PDF-1.7\n')], 'application/pdf'],
    ['архив', [Buffer.from([0x50, 0x4b, 3, 4])], 'application/zip'],
    ['текст', [Buffer.from('привет, a < b')], 'text/plain'],
    ['знак разрезан между кусками', [euro.subarray(0, euro.length - 1), euro.subarray(euro.length - 1)], 'text/plain'],
    ['оборванный знак', [euro.subarray(0, euro.length - 1)], 'application/octet-stream'],
    ['нулевой байт', [Buffer.from('a\0b')], 'application/octet-stream'],
    ['не UTF-8 в конце', [Buffer.from('x'.repeat(9000)), Buffer.from([0xff])], 'application/octet-stream'],
    ['HTML', [Buffer.from('\ufeff  <!-- c -->\n<!DOCTYPE html><p>')], 'text/html'],
    ['script', [Buffer.from('<script>alert(1)</script>')], 'text/html'],
    ['SVG с объявлением', [Buffer.from('<?xml version="1.0"?>\n<!DOCTYPE svg PUBLIC "x" "y">\n<svg xmlns="x">')], 'image/svg+xml'],
  ])('%s', (_n, chunks, want) => {
    expect(typeOf(...chunks)).toBe(want);
  });
});

describe('Content-Disposition', () => {
  it('кавычки, кириллица и перевод строки из заголовка не вырываются', () => {
    expect(disposition('attachment', 'отчёт "1".txt')).toBe(`attachment; filename="_____ _1_.txt"; filename*=UTF-8''%D0%BE%D1%82%D1%87%D1%91%D1%82%20%221%22.txt`);
    expect(disposition('attachment', 'a\ud800\r\nb')).toBe(`attachment; filename="a___b"; filename*=UTF-8''a%EF%BF%BD%0D%0Ab`);
    expect(disposition('inline', "a'(b)*.txt")).toContain("filename*=UTF-8''a%27%28b%29%2A.txt");
  });
});

const CHAT: string = randomUUID();
const PERSONAL: string = randomUUID();
/** Чат уведомлений алисы (4.1). */
const HOME: string = randomUUID();

/** Шов в памяти: алиса владеет обоими чатами; остальным всё — not-found. */
class FakeFiles implements Files {
  rows = new Map<string, FileAccess>();
  deleted = new Set<string>();
  locked = false;
  registerFails: Error | null = null;
  journalFails = false;
  used = 0;
  downloads: string[] = [];
  forbidden = new Set<string>();
  async beginUpload(actor: JournalActor, chatId: string, name: unknown): Promise<FileResult<UploadTicket>> {
    if (actor.id === 'alice' && chatId === HOME) return { ok: false, error: 'files-not-here' };
    if (actor.id !== 'alice' || ![CHAT, PERSONAL].includes(chatId)) return { ok: false, error: 'not-found' };
    if (typeof name !== 'string' || name === '') return { ok: false, error: 'bad-name' };
    if (this.locked && chatId === PERSONAL) throw new PersonalClosedError();
    const key = chatId === PERSONAL ? randomBytes(32) : null;
    return { ok: true, value: { id: randomUUID(), chatId, place: null, name, key, sealedKey: key, nameSealed: null } };
  }
  places: UploadPlace[] = [];
  async beginBaseUpload(actor: JournalActor, name: unknown, place: UploadPlace): Promise<FileResult<UploadTicket>> {
    if (actor.id !== 'alice') return { ok: false, error: 'upload-forbidden' };
    if (typeof name !== 'string' || name === '') return { ok: false, error: 'bad-name' };
    if (place.visibility === 'никому') return { ok: false, error: 'bad-visibility' };
    this.places.push(place);
    return { ok: true, value: { id: randomUUID(), chatId: null, place, name, key: null, sealedKey: null, nameSealed: null } };
  }
  async register(actor: JournalActor, ticket: UploadTicket, stored: { sizeBytes: number; mime: string }): Promise<FileResult<StoredFile>> {
    if (this.registerFails) throw this.registerFails;
    const file: StoredFile = { id: ticket.id, name: ticket.name, authorId: actor.id, source: ticket.chatId === null ? 'base-upload' : 'chat-upload', chatId: ticket.chatId, ...stored, state: 'checking', personal: ticket.key !== null, canMakePersonal: false, titleForAll: false, ask: ticket.key !== null, createdAt: new Date() };
    this.rows.set(file.id, { file, key: ticket.key });
    return { ok: true, value: file };
  }
  to(id: string, state: StoredFile['state']): void {
    const r = this.rows.get(id);
    if (r) this.rows.set(id, { ...r, file: { ...r.file, state } });
  }
  async pass(id: string): Promise<null> {
    this.to(id, 'ready');
    return null;
  }
  async lost(id: string): Promise<void> {
    this.to(id, 'ready');
  }
  async block(id: string): Promise<boolean> {
    this.to(id, 'quarantined');
    return true;
  }
  async unchecked(): Promise<UncheckedFile[]> {
    return [];
  }
  async toCheck(): Promise<null> {
    return null;
  }
  async statesOf(ids: readonly string[]): Promise<Map<string, StoredFile['state']>> {
    return new Map(ids.flatMap((id) => (this.rows.has(id) ? [[id, this.rows.get(id)?.file.state as StoredFile['state']] as const] : [])));
  }
  async statesFor(actor: JournalActor, ids: readonly string[]): Promise<Map<string, StoredFile['state']>> {
    return actor.id === 'alice' ? this.statesOf(ids.filter((id) => !this.deleted.has(id))) : new Map();
  }
  async ownPersonal(_actor: JournalActor, ids: readonly string[]): Promise<ReadonlySet<string>> {
    return this.personalOf(ids);
  }
  async personalOf(ids: readonly string[]): Promise<ReadonlySet<string>> {
    return new Set(ids.filter((id) => this.rows.get(id)?.file.personal === true));
  }
  async asks(actor: JournalActor, ids: readonly string[]): Promise<ReadonlySet<string>> {
    return new Set(ids.filter((id) => actor.id === 'alice' && this.rows.get(id)?.file.ask === true));
  }
  answers: [readonly string[], string][] = [];
  async answerOrigin(actor: JournalActor, ids: readonly string[], answer: OriginAnswer): Promise<FileResult<void>> {
    if (actor.id !== 'alice' || !ids.every((id) => this.rows.has(id))) return { ok: false, error: 'not-found' };
    if (this.locked) throw new PersonalClosedError();
    if (!ids.every((id) => this.rows.get(id)?.file.ask)) return { ok: false, error: 'answered' };
    for (const id of ids) {
      const r = this.rows.get(id);
      if (r) this.rows.set(id, { ...r, file: { ...r.file, ask: false } });
    }
    this.answers.push([ids, answer]);
    return { ok: true, value: undefined };
  }
  async quarantinedIds(): Promise<string[]> {
    return [...this.rows.values()].filter((r) => r.file.state === 'quarantined').map((r) => r.file.id);
  }
  async backupIds(): Promise<string[]> {
    return [];
  }
  async access(actor: JournalActor, id: string): Promise<FileResult<FileAccess>> {
    const r = this.rows.get(id);
    if (!r || this.deleted.has(id)) return { ok: false, error: 'not-found' };
    if (this.forbidden.has(id)) return { ok: false, error: 'forbidden' };
    return actor.id === 'alice' ? { ok: true, value: r } : { ok: false, error: 'not-found' };
  }
  async get(actor: JournalActor, id: string): Promise<FileResult<StoredFile>> {
    const r = await this.access(actor, id);
    return r.ok ? { ok: true, value: r.value.file } : r;
  }
  async text(): Promise<FileResult<FileText>> {
    // Текст отдаёт адрес базы: он проверяется в base.test.ts и на настоящей базе.
    return { ok: false, error: 'not-found' };
  }
  async recordDownload(_actor: JournalActor, file: StoredFile): Promise<void> {
    if (this.journalFails) throw Object.assign(new Error('журнал'), { code: 'JOURNAL_UNAVAILABLE' });
    this.downloads.push(file.id);
  }
  async remove(actor: JournalActor, id: string): Promise<FileResult<void>> {
    const r = await this.access(actor, id);
    if (!r.ok) return r;
    this.deleted.add(id);
    return { ok: true, value: undefined };
  }
  async textInfo(): Promise<Map<string, FileTextInfo>> {
    // Сведения о тексте проверяются на настоящей базе (packages/db).
    return new Map();
  }
  async modelText(): Promise<string | null> {
    return null;
  }
  async ofChat(_actor: JournalActor, chatId: string, ids: readonly string[], withFresh = false): Promise<Map<string, FileAccess>> {
    return new Map<string, FileAccess>(ids.flatMap((id) => {
      const r = this.rows.get(id);
      return r && r.file.chatId === chatId && (r.file.state === 'ready' || (withFresh && r.file.state === 'checking')) && !this.deleted.has(id) ? [[id, r] as const] : [];
    }));
  }
  async typeOld(): Promise<number> {
    return 0;
  }
  async usedBytes(): Promise<number> {
    return this.used;
  }
  async allIds(): Promise<string[]> {
    return [...this.rows.keys()];
  }
}

describe('адреса файлов', () => {
  let files: FakeFiles;
  let store: FileStore;
  let free: number;
  let kicks: number;
  let works: number;
  let server: Server;
  let base: string;
  beforeEach(async () => {
    files = new FakeFiles();
    free = 100 * 1024 ** 3;
    kicks = 0;
    works = 0;
    store = { ...folderFileStore(dir), freeBytes: async () => free };
    server = createServer(createHandler(SHA, async () => true, undefined, { whoAmI: stubWhoAmI, files: createFileRoutes({ whoAmI: stubWhoAmI, files, store, onUploaded: () => (kicks += 1), onWork: () => (works += 1) }) }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  const head = (who: string): Record<string, string> => ({ cookie: `system-stub-user=${who}`, origin: base });
  const upload = (body: Uint8Array | string, o: { chat?: string; name?: string; who?: string; type?: string } = {}): Promise<Response> =>
    fetch(`${base}/api/chats/${o.chat ?? CHAT}/files?name=${encodeURIComponent(o.name ?? 'файл.txt')}`, {
      method: 'POST',
      body: typeof body === 'string' ? body : Buffer.from(body),
      headers: { ...head(o.who ?? 'employee:alice'), 'Content-Type': o.type ?? 'application/octet-stream' },
    });
  const call = (path: string, who = 'employee:alice', method = 'GET'): Promise<Response> => fetch(base + path, { method, headers: head(who) });
  const onDisk = async (): Promise<number> => (await store.list()).length;
  const idOf = async (r: Response): Promise<string> => {
    expect(r.status).toBe(201);
    const { id } = (await r.json()) as { id: string };
    // Проверка прошла (5.8).
    await files.pass(id);
    return id;
  };

  it('«личное или рабочее» (5.15): вопрос виден в карточке; один ответ на файлы сообщения; рабочий уходит на разбор текста; отказы — своими кодами', async () => {
    const ids = [await idOf(await upload('а', { chat: PERSONAL })), await idOf(await upload('б', { chat: PERSONAL }))];
    const answer = (body: unknown, who = 'employee:alice'): Promise<Response> =>
      fetch(`${base}/api/files/origin`, { method: 'POST', headers: { ...head(who), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const ask = async (id: string | undefined): Promise<unknown> => ((await (await call(`/api/files/${id}`)).json()) as { ask: unknown }).ask;
    expect(await ask(ids[0])).toBe(true);
    for (const [body, field] of [
      [{ answer: 'work' }, 'ids'],
      [{ ids: [], answer: 'work' }, 'ids'],
      [{ ids: [7], answer: 'work' }, 'ids'],
      [{ ids: Array.from({ length: 11 }, () => ids[0]), answer: 'work' }, 'ids'],
      [{ ids, answer: 'ask' }, 'answer'],
    ] as const) {
      const r = await answer(body);
      expect([r.status, await r.json()]).toEqual([400, { error: 'bad-request', field }]);
    }
    expect((await answer({ ids, answer: 'work' }, 'employee:bob')).status).toBe(404);
    expect((await answer({ ids, answer: 'work' }, 'nobody')).status).toBe(401);
    expect((await call('/api/files/origin')).status).toBe(405);
    files.locked = true;
    expect((await answer({ ids, answer: 'work' })).status).toBe(423);
    files.locked = false;
    expect([files.answers, works]).toEqual([[], 0]);
    expect((await answer({ ids: [ids[0]], answer: 'personal' })).status).toBe(204);
    expect(works).toBe(0);
    expect((await answer({ ids: [ids[1]], answer: 'work' })).status).toBe(204);
    expect([files.answers, works, await ask(ids[1])]).toEqual([[[[ids[0]], 'personal'], [[ids[1]], 'work']], 1, false]);
    const again = await answer({ ids, answer: 'work' });
    expect([again.status, await again.json()]).toEqual([409, { error: 'answered' }]);
  });

  it('адрес загрузки — файлы, а не чат', () => {
    expect(isFilesPath(`/api/chats/${CHAT}/files`)).toBe(true);
    expect(isFilesPath(`/api/chats/${CHAT}/messages`)).toBe(false);
    expect(isFilesPath('/api/files/x/content')).toBe(true);
  });

  it('загрузил — карточка, скачивание байт в байт, запись в журнал; файл отдан на проверку', async () => {
    const r = await upload('привет\n');
    expect(r.status).toBe(201);
    const made = (await r.json()) as Record<string, unknown>;
    expect(Object.keys(made).sort()).toEqual(['createdAt', 'id', 'mime', 'name', 'sizeBytes', 'state']);
    expect(made).toMatchObject({ name: 'файл.txt', sizeBytes: 13, mime: 'text/plain', state: 'processing' });
    expect(kicks).toBe(1);
    const card = await call(`/api/files/${String(made['id'])}`);
    expect(await card.json()).toEqual({ ...made, authorId: 'alice', source: 'chat-upload', chatId: CHAT, ask: false });
    const got = await call(`/api/files/${String(made['id'])}/content`);
    expect(got.status).toBe(200);
    expect(await got.text()).toBe('привет\n');
    expect(got.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(got.headers.get('content-length')).toBe('13');
    expect(got.headers.get('content-disposition')).toMatch(/^attachment; /);
    expect(got.headers.get('x-content-type-options')).toBe('nosniff');
    expect(got.headers.get('cache-control')).toBe('no-store');
    expect(got.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(files.downloads).toEqual([made['id']]);
  });

  it('наружу — processing, ready и failed; пойманный своими словами не называется (5.8; Т17.24)', async () => {
    const id = await idOf(await upload('x'));
    const state = async (): Promise<unknown> => ((await (await call(`/api/files/${id}`)).json()) as { state: unknown }).state;
    expect(await state()).toBe('ready');
    files.to(id, 'checking');
    expect(await state()).toBe('processing');
    files.to(id, 'quarantined');
    expect(await state()).toBe('failed');
    // Лента чата — теми же словами; чужому и у удалённого состояния нет.
    const chatFiles = createChatFiles(files, store, NO_MEMORY);
    expect([...(await chatFiles.states({ id: 'alice', email: 'a' }, [id]))]).toEqual([[id, 'failed']]);
    expect((await chatFiles.states({ id: 'bob', email: 'b' }, [id])).size).toBe(0);
    // Для модели пойманный — отдельным списком, и после удаления тоже.
    const part: FilePart = { type: 'file', fileId: id, name: 'a', mime: 'text/plain', sizeBytes: 1 };
    files.deleted.add(id);
    expect([...(await chatFiles.caught([part, part]))]).toEqual([id]);
    files.to(id, 'ready');
    expect((await chatFiles.caught([part])).size).toBe(0);
  });

  it('ответ ждёт проверку файла, но не дольше срока; остановка ответа — раньше (5.8)', async () => {
    const id = await idOf(await upload('x'));
    const part: FilePart = { type: 'file', fileId: id, name: 'a', mime: 'text/plain', sizeBytes: 1 };
    const timed = async (work: Promise<void>): Promise<number> => {
      const at = Date.now();
      await work;
      return Date.now() - at;
    };
    const never = new AbortController().signal;
    expect(await timed(createChatFiles(files, store, NO_MEMORY).checked([part], never))).toBeLessThan(200);
    files.to(id, 'checking');
    const waiting = createChatFiles(files, store, NO_MEMORY).checked([part], never);
    setTimeout(() => files.to(id, 'ready'), 100);
    expect(await timed(waiting)).toBeLessThan(2000);
    files.to(id, 'checking');
    const short = await timed(createChatFiles(files, store, NO_MEMORY, 300).checked([part], never));
    expect(short).toBeGreaterThanOrEqual(250);
    expect(short).toBeLessThan(2000);
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 50);
    expect(await timed(createChatFiles(files, store, NO_MEMORY).checked([part], stop.signal))).toBeLessThan(2000);
    // На проверке файл приложить можно, содержимым модели он не уходит; пойманный — нельзя.
    const alice: JournalActor = { id: 'alice', email: 'a' };
    expect(await createChatFiles(files, store, NO_MEMORY).attach(alice, CHAT, [id])).toHaveLength(1);
    expect((await createChatFiles(files, store, NO_MEMORY).texts(alice, CHAT, [part])).size).toBe(0);
    files.to(id, 'quarantined');
    expect(await createChatFiles(files, store, NO_MEMORY).attach(alice, CHAT, [id])).toBeNull();
  });

  it('прямо в базу (5.6): POST /api/files — место из запроса, байты на диске, текст пора доставать; отказы до приёма', async () => {
    const put = (query: string, who = 'employee:alice', type = 'application/octet-stream'): Promise<Response> =>
      fetch(`${base}/api/files?${query}`, { method: 'POST', body: 'регламент', headers: { ...head(who), 'Content-Type': type } });
    const r = await put('name=a.txt&visibility=shared&categoryId=c1&categoryId=c2');
    const made = (await r.json()) as { id: string };
    expect([r.status, made]).toEqual([201, expect.objectContaining({ name: 'a.txt', mime: 'text/plain' })]);
    expect(await (await call(`/api/files/${made.id}`)).json()).toMatchObject({ source: 'base-upload', chatId: null });
    expect((await put('name=b.txt')).status).toBe(201);
    expect(files.places).toEqual([{ visibility: 'shared', categoryIds: ['c1', 'c2'] }, {}]);
    expect([kicks, await onDisk()]).toEqual([2, 2]);
    const no = async (x: Promise<Response>): Promise<unknown[]> => [(await x).status, await (await x).json()];
    expect(await no(put('name=c.txt', 'employee:bob'))).toEqual([403, { error: 'upload-forbidden' }]);
    expect(await no(put('name='))).toEqual([400, { error: 'bad-request', field: 'name' }]);
    expect(await no(put(`name=c&visibility=${encodeURIComponent('никому')}`))).toEqual([400, { error: 'bad-visibility' }]);
    expect((await put('name=c', 'employee:alice', 'text/plain')).status).toBe(415);
    expect((await call('/api/files')).status).toBe(405);
    expect([kicks, await onDisk()]).toEqual([2, 2]);
  });

  it('?view=1 показывает разрешённые типы, HTML и SVG — только скачивание', async () => {
    const text = await idOf(await upload('просто'));
    const html = await idOf(await upload('<html><script>1</script>'));
    const svg = await idOf(await upload('<svg onload="x()">'));
    const kind = async (id: string): Promise<string | undefined> => (await call(`/api/files/${id}/content?view=1`)).headers.get('content-disposition')?.split(';')[0];
    expect([await kind(text), await kind(html), await kind(svg)]).toEqual(['inline', 'attachment', 'attachment']);
  });

  it('личный: на диске шифротекст, скачивается открытым; больше одного куска', async () => {
    const plain = Buffer.concat([Buffer.from('СЕКРЕТ'), randomBytes(CHUNK + 5)]);
    const id = await idOf(await upload(plain, { chat: PERSONAL }));
    const raw = await readFile(store.pathOf(id));
    expect(raw).toHaveLength(sealedSize(plain.length));
    expect(raw.includes(Buffer.from('СЕКРЕТ'))).toBe(false);
    expect(Buffer.from(await (await call(`/api/files/${id}/content`)).arrayBuffer()).equals(plain)).toBe(true);
  });

  it('хранилище ключей заперто — 423 до приёма, на диске пусто', async () => {
    files.locked = true;
    const r = await upload('x', { chat: PERSONAL });
    expect([r.status, await r.json()]).toEqual([423, { error: 'personal-closed' }]);
    expect(await onDisk()).toBe(0);
  });

  it('байты пропали или испорчены — 503 file-missing, в журнал не пишется', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const a = await idOf(await upload('один'));
    const b = await idOf(await upload('два', { chat: PERSONAL }));
    await store.remove(a);
    await writeFile(store.pathOf(b), randomBytes((await store.size(b)) ?? 0));
    for (const id of [a, b]) {
      const r = await call(`/api/files/${id}/content`);
      expect([r.status, await r.json()]).toEqual([503, { error: 'file-missing' }]);
    }
    expect(files.downloads).toEqual([]);
    errors.mockRestore();
  });

  it('испорчен второй кусок — соединение рвётся, целым файл не выглядит', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const id = await idOf(await upload(randomBytes(2 * CHUNK), { chat: PERSONAL }));
    const raw = await readFile(store.pathOf(id));
    raw[CHUNK + 100] = (raw[CHUNK + 100] ?? 0) ^ 1;
    await writeFile(store.pathOf(id), raw);
    const r = await call(`/api/files/${id}/content`);
    await expect(r.arrayBuffer()).rejects.toThrow();
    errors.mockRestore();
  });

  it('журнал недоступен — 503, байты не отданы', async () => {
    const id = await idOf(await upload('x'));
    files.journalFails = true;
    const r = await call(`/api/files/${id}/content`);
    expect([r.status, await r.json()]).toEqual([503, { error: 'journal-unavailable' }]);
  });

  it('чужому и несуществующему — 404, видимому только названием — 403; без входа 401; метод 405; без шва 503', async () => {
    const id = await idOf(await upload('x'));
    for (const path of [`/api/files/${id}`, `/api/files/${id}/content`]) {
      expect((await call(path, 'employee:bob')).status).toBe(404);
      expect((await call(path, 'nobody!')).status).toBe(401);
    }
    expect((await call(`/api/files/${randomUUID()}`)).status).toBe(404);
    expect((await call('/api/files/')).status).toBe(404);
    expect((await upload('x', { who: 'employee:bob' })).status).toBe(404);
    files.forbidden.add(id);
    expect((await call(`/api/files/${id}/content`)).status).toBe(403);
    expect((await call(`/api/files/${id}`, 'employee:alice', 'PATCH')).headers.get('allow')).toBe('GET, DELETE');
    expect((await call(`/api/chats/${CHAT}/files`)).status).toBe(405);
    const bare = createFileRoutes({ whoAmI: stubWhoAmI });
    await expect(bare({ headers: head('employee:alice') } as never, {} as never, `/api/files/${id}`, 'GET')).rejects.toMatchObject({ status: 503 });
  });

  it('удаление: 204, дальше 404, байты остаются', async () => {
    const id = await idOf(await upload('x'));
    expect((await call(`/api/files/${id}`, 'employee:alice', 'DELETE')).status).toBe(204);
    expect((await call(`/api/files/${id}/content`)).status).toBe(404);
    expect(await onDisk()).toBe(1);
  });

  it('отказы загрузки: пустой, имя, не байты, чат уведомлений, место; на диске пусто', async () => {
    const said = async (r: Response): Promise<unknown[]> => [r.status, await r.json()];
    expect(await said(await upload(''))).toEqual([400, { error: 'empty-file' }]);
    expect(await said(await upload('x', { name: '' }))).toEqual([400, { error: 'bad-request', field: 'name' }]);
    expect(await said(await upload('x', { type: 'multipart/form-data; boundary=x' }))).toEqual([415, { error: 'bytes-only' }]);
    expect(await said(await upload('x', { chat: HOME }))).toEqual([409, { error: 'files-not-here' }]);
    files.used = FILE_LIMITS.totalMax;
    expect(await said(await upload('x'))).toEqual([507, { error: 'no-space' }]);
    files.used = 0;
    free = UPLOAD_LIMITS.freeMin;
    expect(await said(await upload('x'))).toEqual([507, { error: 'no-space' }]);
    expect(await onDisk()).toBe(0);
  });

  it('больше 50 МБ — 413 и по заявленному размеру, и по счёту байтов; на диске пусто', async () => {
    const big = Buffer.alloc(FILE_LIMITS.fileMax + 1);
    const byHeader = await upload(big);
    expect([byHeader.status, await byHeader.json()]).toEqual([413, { error: 'too-large' }]);
    // Без Content-Length: тело кусками.
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(`${base}/api/chats/${CHAT}/files?name=x`, { method: 'POST', headers: { ...head('employee:alice'), 'Content-Type': 'application/octet-stream', 'Transfer-Encoding': 'chunked' } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end(big);
    });
    expect(status).toBe(413);
    expect(await onDisk()).toBe(0);
    expect(await readdir(join(dir, '.tmp'))).toEqual([]);
  }, 30_000);

  it('ровно 50 МБ проходит', async () => {
    expect((await upload(Buffer.alloc(FILE_LIMITS.fileMax, 0x61))).status).toBe(201);
  }, 30_000);

  it('запись в базу не прошла — байты убраны', async () => {
    files.registerFails = Object.assign(new Error('журнал'), { code: 'JOURNAL_UNAVAILABLE' });
    expect((await upload('x')).status).toBe(503);
    expect(await onDisk()).toBe(0);
  });

  it('человек оборвал загрузку — следов нет, место загрузки освобождено', async () => {
    for (let i = 0; i < 3; i += 1) {
      await new Promise<void>((resolve) => {
        const req = request(`${base}/api/chats/${CHAT}/files?name=x`, { method: 'POST', headers: { ...head('employee:alice'), 'Content-Type': 'application/octet-stream', 'Content-Length': '1000000' } });
        req.on('error', () => undefined);
        req.on('close', () => resolve());
        req.write(Buffer.alloc(1000));
        setTimeout(() => req.destroy(), 50);
      });
    }
    await vi.waitFor(async () => expect(await readdir(join(dir, '.tmp'))).toEqual([]));
    expect(await onDisk()).toBe(0);
    expect((await upload('x')).status).toBe(201);
  });

  it('третья одновременная загрузка — 429, больше 30 в минуту — 429 с Retry-After', async () => {
    const slow = [0, 1].map(() => {
      const req = request(`${base}/api/chats/${CHAT}/files?name=x`, { method: 'POST', headers: { ...head('employee:alice'), 'Content-Type': 'application/octet-stream', 'Content-Length': '10' } });
      req.on('error', () => undefined);
      const done = new Promise<number>((r) => req.on('response', (res) => (res.resume(), r(res.statusCode ?? 0))));
      req.write('12345');
      return { req, done };
    });
    await vi.waitFor(async () => expect(await readdir(join(dir, '.tmp'))).toHaveLength(2));
    const third = await upload('x');
    expect([third.status, await third.json()]).toEqual([429, { error: 'too-many' }]);
    for (const s of slow) s.req.end('67890');
    expect(await Promise.all(slow.map((s) => s.done))).toEqual([201, 201]);
    for (let i = 0; i < 28; i += 1) expect((await upload('x')).status).toBe(201);
    const over = await upload('x');
    expect(over.status).toBe(429);
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  it('содержимое для модели: только текст этого чата, в пределах; остальные — без содержимого', async () => {
    const parts: FilePart[] = [];
    const add = async (body: Uint8Array | string, name: string, chat = CHAT): Promise<FilePart> => {
      const id = await idOf(await upload(body, { name, chat }));
      const f = files.rows.get(id)?.file as StoredFile;
      const p: FilePart = { type: 'file', fileId: id, name, mime: f.mime, sizeBytes: f.sizeBytes };
      parts.push(p);
      return p;
    };
    const chatFiles = createChatFiles(files, store, { openFile: async () => null });
    const alice: JournalActor = { id: 'alice', email: 'a' };
    const small = await add('малый', 'a.txt');
    const max = await add('я'.repeat(UPLOAD_LIMITS.modelFileChars), 'b.txt');
    const over = await add('x'.repeat(UPLOAD_LIMITS.modelFileChars + 1), 'c.txt');
    const png = await add(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'd.png');
    const foreign = await add('личное', 'e.txt', PERSONAL);
    // Не помещается в остаток общего предела; следующий, меньший, помещается.
    const second = await add('z'.repeat(UPLOAD_LIMITS.modelFileChars), 'f.txt');
    const last = await add('ещё', 'g.txt');
    const got = await chatFiles.texts(alice, CHAT, parts);
    expect([...got.keys()]).toEqual([small.fileId, max.fileId, last.fileId]);
    expect(got.get(small.fileId)).toBe('малый');
    for (const p of [over, png, foreign, second]) expect(got.has(p.fileId)).toBe(false);
    // Личный читается расшифрованным в своём чате; удалённый не уходит.
    expect((await chatFiles.texts(alice, PERSONAL, [foreign])).get(foreign.fileId)).toBe('личное');
    files.deleted.add(small.fileId);
    expect((await chatFiles.texts(alice, CHAT, [small])).size).toBe(0);
    expect(await chatFiles.attach(alice, CHAT, [max.fileId, png.fileId])).toEqual([max, png]);
    expect(await chatFiles.attach(alice, CHAT, [max.fileId, foreign.fileId])).toBeNull();
    expect(await chatFiles.attach(alice, CHAT, [small.fileId])).toBeNull();
  });

  it('картинки и PDF содержимым (5.4): только что берёт поставщик, в пределах, новые первыми; личный — расшифрованный', async () => {
    const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const add = async (body: Uint8Array, name: string, chat = CHAT): Promise<FilePart> => {
      const id = await idOf(await upload(body, { name, chat }));
      const f = files.rows.get(id)?.file as StoredFile;
      return { type: 'file', fileId: id, name, mime: f.mime, sizeBytes: f.sizeBytes };
    };
    const chatFiles = createChatFiles(files, store, { openFile: async () => null });
    const alice: JournalActor = { id: 'alice', email: 'a' };
    const png = await add(PNG, 'настоящее имя.png');
    const gif = await add(Buffer.from('GIF89a..'), 'b.gif');
    const pdf = await add(Buffer.concat([Buffer.from('%PDF-1.7 '), Buffer.alloc(ATTACH_LIMITS.totalMax - 9 - PNG.length - 8)]), 'c.pdf');
    const big = await add(Buffer.concat([PNG, Buffer.alloc(ATTACH_LIMITS.imageMax)]), 'd.png');
    const one = await add(PNG, 'e.png');
    const text = await add(Buffer.from('текст'), 'f.txt');
    const secret = await add(PNG, 'g.png', PERSONAL);
    const all = [png, gif, pdf, big, one, text, secret];
    const ids = async (provider: 'anthropic' | 'google' | 'openai-compatible', parts = all): Promise<string[]> => [...(await chatFiles.attachments(alice, CHAT, provider, parts)).keys()];
    // png + gif + pdf занимают предел целиком: ещё одна картинка уходит ссылкой.
    expect(await ids('anthropic')).toEqual([png.fileId, gif.fileId, pdf.fileId]);
    expect(await ids('google')).toEqual([png.fileId, pdf.fileId, one.fileId]);
    expect(await ids('openai-compatible')).toEqual([]);
    const got = await chatFiles.attachments(alice, CHAT, 'openai', [png]);
    expect(got.get(png.fileId)).toEqual({ type: 'file', fileId: png.fileId, mime: 'image/png', name: 'image.png', data: PNG });
    expect(Buffer.from((await chatFiles.attachments(alice, PERSONAL, 'anthropic', [secret])).get(secret.fileId)?.data ?? []).equals(PNG)).toBe(true);
    files.deleted.add(png.fileId);
    expect(await ids('anthropic', [png, one])).toEqual([one.fileId]);
  });

  it('read_file и search_file (5.4): права решает шов памяти; не текст, нет байтов и исчерпанный предел — отказ', async () => {
    const id = await idOf(await upload('Привет, смета на 42', { chat: PERSONAL }));
    const png = await idOf(await upload(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])));
    const opened: string[] = [];
    const chatFiles = createChatFiles(files, store, {
      openFile: async (_reader, fileId) => {
        opened.push(fileId);
        return files.rows.get(fileId) ?? null;
      },
    });
    const reader = { actor: { id: 'alice', email: 'a' }, agentId: 'agent', chatId: PERSONAL };
    const read = (fileId: string, allowed = 100) => chatFiles.run(reader, { tool: 'read', id: fileId, offset: 8, length: 5 }, allowed);
    expect(await read(id)).toMatchObject({ text: `File: ${id}\nCharacters: 8-13 of 19\n\nсмета`, isError: false, chars: 5 });
    expect(await chatFiles.run(reader, { tool: 'search', id, query: 'СМЕТА', offset: 0 }, 100)).toMatchObject({ kept: `File: ${id}\nMatches: 1, more: no` });
    expect(await read(png)).toMatchObject({ text: 'this file has no readable text', isError: true });
    expect(await read(randomUUID())).toMatchObject({ text: 'record not found', isError: true });
    await store.remove(id);
    expect(await read(id)).toMatchObject({ text: 'record not found', isError: true });
    opened.length = 0;
    expect(await read(id, 0)).toMatchObject({ text: 'file reading limit for this answer is reached', isError: true });
    expect(opened).toEqual([]);
  });

  it('уборка: без записи и недописанное старше суток — убраны; свежее, известное и удалённое — нет; байты пойманного, оставшиеся на месте, уходят в карантин', async () => {
    const known = await idOf(await upload('x'));
    const gone = await idOf(await upload('y'));
    files.deleted.add(gone);
    const caught = await idOf(await upload('v'));
    files.to(caught, 'quarantined');
    const [orphan, fresh] = [randomUUID(), randomUUID()];
    for (const id of [orphan, fresh]) await store.put(id, from(Buffer.from('z')));
    await mkdir(join(dir, '.tmp'), { recursive: true });
    await writeFile(join(dir, '.tmp', 'old'), 'x');
    await writeFile(join(dir, '.tmp', 'new'), 'x');
    const old = new Date(Date.now() - 25 * 3600_000);
    for (const p of [store.pathOf(known), store.pathOf(gone), store.pathOf(orphan), join(dir, '.tmp', 'old')]) await utimes(p, old, old);
    expect(await cleanupFiles(files, store, folderQuarantine(join(dir, 'quarantine'), store))).toEqual({ orphans: 1, unfinished: 1 });
    expect((await store.list()).map((b) => b.id).sort()).toEqual([known, gone, fresh].sort());
    expect(await readdir(join(dir, '.tmp'))).toEqual(['new']);
    expect(await readFile(join(dir, 'quarantine', caught.slice(0, 2), caught), 'utf8')).toBe('v');
  });
});
