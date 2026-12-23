import { randomUUID } from 'node:crypto';
import type { Browser, Page } from '@playwright/test';
import { expect, test } from '../../support/test';
import { browserFetch, type BrowserResponse } from '../stage1/support/browser-api';
import { ensureInstalled } from '../stage1/support/install';
import { invitedPerson, masterPage, signInAsInvitedUser } from '../stage1/support/people';
import { CATEGORIES_API, THINGS_API } from '../stage2/support/paths';
import { createChatApi, ensurePersonalKey, json, parse } from '../stage3/support/llm';
import { docx, pdf } from './support/documents';
import { uploadOk, uploadToBase, type Uploaded } from './support/files';
import { allowUpload, idOf } from './support/roles';

// Короткие пределы на действия и переходы: тест с пометкой «ждём падения» должен падать на своей проверке,
// а не по общему пределу теста (таймаут Playwright ожидаемым падением не считается). Ожидания expect — 5 с.
test.use({ actionTimeout: 5_000, navigationTimeout: 15_000 });

// Карточка 5.0 (#252, объём 7947833601): сервер «Базы знаний», карточка 5.6 (#268), договор 7947819782, решение тимлида
// 7947833253. Строки ТЗ ревизии 553. Экрана ещё нет, всё проверяется запросами к серверу.
// Право роли на загрузку в базу — в roles.spec.ts: человеку, которому меняют роль, роль ставят только там.
// Не проверяются: поиск по смыслу (Т16.18–Т16.23), подтип (Т16.34), отбор агентом (Т16.37), поиск по тексту сообщений —
// их в 5.6 нет; запертое личное, пределы разбора и битые файлы — тесты разработчика.
// Люди: Мастер и один приглашённый человек прогона; новых приглашений тест не делает.
// Пометки «ждём падения» — в tests/expected-fail.json под «5.6».

const BASE_API = '/api/base';

type Item = {
  access: boolean;
  id: string;
  kind: string;
  title: string;
  type?: string;
  author?: { id: string; email: string };
  createdAt?: string;
  categoryIds?: string[];
  visibility?: string;
  file?: { mime: string; sizeBytes: number; source: string } | null;
  match?: 'title' | 'text' | null;
  snippet?: string | null;
  text?: string;
  chatId?: string | null;
};
type Found = { items: Item[]; next: string | null; personal: string };
type Query = Record<string, string | string[]>;

/** Слово, которого нет ни в одной другой вещи прогона: буквы и цифры, без окончаний, которые меняет словарь. */
const word = () => `zq${Math.floor(Math.random() * 1e12)}`;
const DAY = 24 * 60 * 60 * 1000;
const date = (shift: number) => new Date(Date.now() + shift * DAY).toISOString().slice(0, 10);

/** Запрос базы с учётом предела продукта — 60 в минуту на человека: на 429 ждём окно, не ослабляя предел. */
async function ask(page: Page, path: string): Promise<BrowserResponse> {
  let res = await browserFetch(page, path);
  for (let i = 0; i < 2 && res.status === 429; i++) {
    test.info().setTimeout(test.info().timeout + 70_000);
    await page.waitForTimeout(65_000);
    res = await browserFetch(page, path);
  }
  return res;
}

function pathOf(query: Query): string {
  const q = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) for (const v of [value].flat()) q.append(key, v);
  return `${BASE_API}?${q}`;
}

async function search(page: Page, query: Query): Promise<Found & { ids: string[]; raw: string }> {
  const res = await ask(page, pathOf(query));
  expect(res.status, `база не ответила на ${JSON.stringify(query)} (${res.text.slice(0, 200)})`).toBe(200);
  const found = parse<Found>(res);
  // Общего числа найденного нет: по нему закрытое считалось бы (договор, п. 1).
  expect(Object.keys(found).sort(), 'в ответе базы не те поля').toEqual(['items', 'next', 'personal']);
  return { ...found, ids: found.items.map((i) => i.id), raw: res.text };
}

const card = (page: Page, id: string): Promise<BrowserResponse> => ask(page, `${BASE_API}/${id}`);

/** Дождаться, пока файл станет находиться по содержимому. */
async function textReady(page: Page, file: Uploaded): Promise<void> {
  await expect
    .poll(async () => parse<Item>(await card(page, file.id)).text, { message: `текст файла «${file.name}» не разобран`, timeout: 60_000, intervals: [1_000, 2_000, 3_000] })
    .toBe('ready');
}

async function put(page: Page, name: string, bytes: Buffer | string): Promise<Uploaded> {
  const res = await uploadToBase(page, name, Buffer.from(bytes));
  expect(res.status, `файл «${name}» не загружен в базу (${res.text.slice(0, 200)})`).toBe(201);
  return parse<Uploaded>(res);
}

async function patch(page: Page, id: string, body: Record<string, unknown>): Promise<void> {
  const res = await browserFetch(page, `${THINGS_API}/${id}`, { method: 'PATCH', ...json(body) });
  expect(res.status, `вещь не изменена (${res.text.slice(0, 200)})`).toBe(200);
}

async function artifact(page: Page, title: string, body: Record<string, unknown> = {}): Promise<string> {
  const res = await browserFetch(page, THINGS_API, { method: 'POST', ...json({ kind: 'artifact', title, ...body }) });
  expect(res.status, `вещь не создана (${res.text.slice(0, 200)})`).toBe(201);
  return parse<{ id: string }>(res).id;
}

async function category(master: Page, name: string, parentId?: string): Promise<string> {
  const res = await browserFetch(master, CATEGORIES_API, { method: 'POST', ...json({ name, ...(parentId ? { parentId } : {}) }) });
  expect(res.status, `категория не создана (${res.text.slice(0, 200)})`).toBe(201);
  return parse<{ id: string }>(res).id;
}

async function withPeople(browser: Browser, page: Page, fn: (master: Page) => Promise<void>): Promise<void> {
  test.setTimeout(150_000);
  await ensureInstalled(browser);
  await ensurePersonalKey(browser);
  const master = await masterPage(browser);
  try {
    await signInAsInvitedUser(page, browser);
    await allowUpload(master.page, page);
    await fn(master.page);
  } finally {
    await master.context.close();
  }
}

test('Т16.03, Т16.09, Т04.05: загруженный в базу файл находится сразу по имени, а после разбора — по словам из текста (TXT, DOCX, PDF); в карточке автор, источник и дата', async ({ browser, page }) => {
  await withPeople(browser, page, async () => {
    const { email } = await invitedPerson(browser);
    const author = await idOf(page);
    for (const [ext, make] of [
      ['txt', (text: string) => Buffer.from(text, 'utf8')],
      ['docx', (text: string) => docx(text)],
      ['pdf', pdf],
    ] as const) {
      const [name, inside] = [word(), word()];
      const bytes = make(`Payment terms ${inside} for the supplier`);
      const before = Date.now() - 60_000; // часы машины тестов и сервера могут расходиться
      const file = await put(page, `Contract-${name}.${ext}`, bytes);

      const now = (await search(page, { q: name })).items;
      expect(now.map((i) => i.id), `.${ext}: сразу после загрузки не находится по имени`).toEqual([file.id]);
      expect(now[0], `.${ext}: в выдаче не те сведения`).toMatchObject({
        access: true,
        kind: 'file',
        title: file.name,
        author: { id: author, email },
        file: { mime: file.mime, sizeBytes: bytes.length, source: 'base-upload' },
        match: 'title',
      });
      const at = Date.parse(now[0]!.createdAt ?? '');
      expect(at >= before && at <= Date.now() + 60_000, `.${ext}: дата в выдаче — не время загрузки`).toBe(true);

      await textReady(page, file);
      const byText = (await search(page, { q: inside })).items;
      expect(byText.map((i) => i.id), `.${ext}: не находится по слову из текста`).toEqual([file.id]);
      expect(byText[0]!.match, `.${ext}: не сказано, что найдено по тексту`).toBe('text');
      expect(byText[0]!.snippet ?? '', `.${ext}: в отрывке нет найденного слова`).toContain(inside);
      expect((byText[0]!.snippet ?? '').length, `.${ext}: отрывок длиннее 200 знаков`).toBeLessThanOrEqual(200);

      const opened = await card(page, file.id);
      expect(opened.status, `.${ext}: карточка не открылась`).toBe(200);
      expect(parse<Item>(opened), `.${ext}: в карточке не те сведения`).toMatchObject({ id: file.id, author: { id: author }, file: { source: 'base-upload' }, chatId: null });
    }
  });
});

test('Т16.15, Т16.35, Т16.37: отбор базы по категории с подкатегориями, типу, автору и дате — вместе и по отдельности; страницы без повторов, общего числа нет, неверный отбор — отказ', async ({ browser, page }) => {
  await withPeople(browser, page, async (master) => {
    const w = word();
    const [bossId, userId] = [await idOf(master), await idOf(page)];
    const top = await category(master, `Договоры ${w}`);
    const sub = await category(master, `Аренда ${w}`, top);
    const other = await category(master, `Прочее ${w}`);
    const inTop = await artifact(master, `${w} верхняя`, { categoryIds: [top] });
    const inSub = await artifact(master, `${w} вложенная`, { categoryIds: [sub] });
    const inOther = await artifact(master, `${w} другая`, { categoryIds: [other] });
    const file = await put(master, `${w} файл.txt`, 'текст');
    await patch(master, file.id, { categoryIds: [sub] });
    const theirs = await artifact(page, `${w} приглашённого`);
    const all = [theirs, file.id, inOther, inSub, inTop];

    const cases: Array<[string, Query, string[]]> = [
      ['без отбора', {}, all],
      ['категория с подкатегорией', { category: top }, [inTop, inSub, file.id]],
      ['подкатегория', { category: sub }, [inSub, file.id]],
      ['тип «файл»', { type: await typeOf(master, file.id) }, [file.id]],
      ['два типа', { type: [await typeOf(master, file.id), await typeOf(master, inTop)] }, all],
      ['автор', { author: userId }, [theirs]],
      ['автор — я', { author: 'me' }, all.filter((id) => id !== theirs)],
      ['с сегодняшнего', { from: date(-1), to: date(1) }, all],
      ['с послезавтра', { from: date(2) }, []],
      ['до позавчера', { to: date(-2) }, []],
      ['всё вместе', { category: top, type: await typeOf(master, inSub), author: bossId, from: date(-1) }, [inTop, inSub]],
    ];
    for (const [what, query, expected] of cases) {
      expect((await search(master, { q: w, ...query })).ids.sort(), `отбор «${what}» дал не то`).toEqual([...expected].sort());
    }
    // Отбор работает и без слов.
    expect((await search(master, { category: top })).ids.sort(), 'отбор по категории без слов дал не то').toEqual([inTop, inSub, file.id].sort());

    const seen: string[] = [];
    let next: string | null = null;
    for (let i = 0; i < all.length; i++) {
      const got: Found & { ids: string[] } = await search(master, { q: w, limit: '2', ...(next === null ? {} : { cursor: next }) });
      expect(got.ids.length, 'страница больше запрошенной').toBeLessThanOrEqual(2);
      seen.push(...got.ids);
      if ((next = got.next) === null) break;
    }
    expect(seen, 'страницы дали не те вещи, повторы или не тот порядок (новые первыми)').toEqual(all);

    for (const [what, query, error] of [
      ['дата не дата', { from: 'вчера' }, 'bad-request'],
      ['категории нет', { category: randomUUID() }, 'bad-category'],
    ] as Array<[string, Query, string]>) {
      const res = await ask(master, pathOf(query));
      expect(res.status, `${what}: не отказано`).toBe(400);
      expect(parse<{ error?: string }>(res).error, `${what}: не та причина`).toBe(error);
    }
  });
});

/** Тип вещи ставит Система; тест берёт его из карточки, а не выдумывает. */
async function typeOf(page: Page, id: string): Promise<string> {
  const type = parse<Item>(await browserFetch(page, `${THINGS_API}/${id}`)).type;
  expect(type, 'у вещи нет типа').toBeTruthy();
  return type!;
}

test('Т11.23, Т16.38, Т16.24: закрытая вещь в поиске видна только названием и только по словам названия — ни по тексту, ни в отборе, ни в списке без слов; скрытой и чужой личной нет вовсе', async ({ browser, page }) => {
  await withPeople(browser, page, async (master) => {
    const bossId = await idOf(master);
    const [w, inside] = [word(), word()];
    const make = async (label: string, visibility: string) => {
      const file = await put(master, `${w} ${label}.txt`, `внутри ${inside}`);
      await patch(master, file.id, { visibility });
      await textReady(master, file);
      return file;
    };
    const open = await make('публичная', 'public');
    const hidden = await make('скрытая', 'hidden');
    const personal = await make('личная рабочая', 'personal');
    const files = [open, hidden, personal];

    // Мастер находит всё — и по названию, и по тексту: значит, слово в тексте действительно ищется.
    for (const q of [w, inside]) expect((await search(master, { q })).ids.sort(), 'Мастер нашёл не все свои вещи').toEqual(files.map((f) => f.id).sort());

    const found = await search(page, { q: w });
    expect(found.items, 'закрытая вещь выдана не одним названием или выдано лишнее').toEqual([{ id: open.id, kind: 'file', title: open.name, type: await typeOf(master, open.id), subtype: null, access: false }]);
    const queries: Array<[string, Query]> = [
      ['по слову из текста', { q: inside }],
      ['по слову названия и слову текста', { q: `${w} ${inside}` }],
      ['с отбором по автору', { q: w, author: bossId }],
      ['с отбором по дате', { q: w, from: date(-1) }],
      ['без слов', { type: await typeOf(master, open.id) }],
    ];
    for (const [what, query] of queries) {
      const got = await search(page, query);
      for (const f of files) expect(got.raw.includes(f.id) || got.raw.includes(f.name), `${what}: человек получил закрытую вещь «${f.name}»`).toBe(false);
    }

    expect((await card(page, open.id)).status, 'карточка публичной вещи без доступа — не 403').toBe(403);
    const absent = await card(page, randomUUID());
    expect(absent.status, 'карточка несуществующей вещи — не 404').toBe(404);
    for (const f of [hidden, personal]) {
      const res = await card(page, f.id);
      expect({ status: res.status, text: res.text }, `карточка невидимой вещи «${f.name}» отличается от несуществующей`).toEqual({ status: absent.status, text: absent.text });
    }

    // Доступ дали — та же вещь находится и по тексту.
    const share = await browserFetch(master, `${THINGS_API}/${hidden.id}/access/${await idOf(page)}`, { method: 'PUT' });
    expect(share.status, 'Мастер не поделился вещью').toBe(204);
    expect((await search(page, { q: inside })).ids, 'после «поделиться» вещь не находится по тексту').toEqual([hidden.id]);
  });
});

test('Т11.16, Т16.10: личный файл из чата находит по имени и по тексту только автор — ни другой человек, ни Мастер не получают о нём ничего', async ({ browser, page }) => {
  await withPeople(browser, page, async (master) => {
    for (const [who, own, whoOther, other] of [
      ['приглашённый', page, 'Мастер', master],
      ['Мастер', master, 'приглашённый', page],
    ] as const) {
      const [name, inside] = [word(), word()];
      const file = await uploadOk(own, await createChatApi(own), `Личное ${name}.txt`, Buffer.from(`Оклад ${inside} в месяц`, 'utf8'));
      await textReady(own, file);
      for (const q of [name, inside]) {
        const mine = await search(own, { q });
        expect(mine.ids, `${who} не находит своё личное (${q === name ? 'имя' : 'текст'})`).toEqual([file.id]);
        expect(mine.personal, `${who}: по личному искали не полностью`).toBe('ok');
        const got = await search(other, { q });
        expect(got.items, `${whoOther} нашёл чужое личное (${q === name ? 'имя' : 'текст'})`).toEqual([]);
        expect(got.next, `${whoOther}: ответ намекает на ещё одну страницу`).toBeNull();
      }
      const type = await typeOf(own, file.id);
      expect((await search(other, { type, author: await idOf(own) })).raw.includes(file.id), `${whoOther}: чужое личное попало в отбор`).toBe(false);
      const [res, absent] = [await card(other, file.id), await card(other, randomUUID())];
      expect({ status: res.status, text: res.text }, `${whoOther}: карточка чужого личного отличается от несуществующей`).toEqual({ status: 404, text: absent.text });
    }
  });
});

test('Н.12: поиск находит английское слово в другой форме и украинское по его началу; слова — в любом порядке, все должны найтись', async ({ browser, page }) => {
  await withPeople(browser, page, async () => {
    const w = word();
    const text = `Payments were approved ${w}. Сторони підписали новий договір, роботу закінчено.`;
    const work = await put(page, `рабочий ${word()}.txt`, text);
    const own = await uploadOk(page, await createChatApi(page), `личный ${word()}.txt`, Buffer.from(text, 'utf8'));
    for (const f of [work, own]) await textReady(page, f);
    const both = [work.id, own.id].sort();
    for (const [q, expected] of [
      ['payment', both], // множественное число
      ['approve', both], // прошедшее время
      ['договору', both], // украинское слово в другом падеже
      ['роботи', both],
      ['роботи payment', both], // порядок слов другой
      ['invoice', []], // такого слова нет: одного совпавшего мало
      ['рахунок', []],
    ] as const) {
      expect((await search(page, { q: `${q} ${w}` })).ids.sort(), `по запросу «${q}» найдено не то`).toEqual(expected);
    }
  });
});

// --- Типы и подтипы (5.10) ---
// Договор — #272, 7949171831 (п. 4) и 7949538810 (адреса); решения тимлида — 7949186165, 7949241062. Смена типа по
// просьбе в чате — в stage3/chat.spec.ts. Пометка «5.10».

const TYPES_API = '/api/types';
const SUBTYPES_API = '/api/system/types/document/subtypes';
type Subtype = { code: string; names: { en: string; uk: string }; builtin?: boolean };
const documentSubtypes = async (page: Page): Promise<Subtype[]> => {
  const res = await browserFetch(page, TYPES_API);
  expect(res.status, 'список типов не ответил').toBe(200);
  return parse<{ items: Array<{ code: string; subtypes: Subtype[] }> }>(res).items.find((t) => t.code === 'document')?.subtypes ?? [];
};
const kindOf = async (page: Page, id: string) => {
  const item = parse<Item & { subtype?: string | null }>(await card(page, id));
  return { type: item.type, subtype: item.subtype ?? null };
};

test('Т16.34, Т04.04: подтип документа узнаётся по имени файла на английском и украинском; ни одного слова или два разных — без подтипа; картинка и прочее — свой тип', async ({ browser, page }) => {
  await withPeople(browser, page, async (master) => {
    const text = Buffer.from('просто строка');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const cases: Array<[string, Buffer, string, string | null]> = [
      ['Monthly report', text, 'document', 'report'],
      ['Звіт за квітень', text, 'document', 'report'],
      ['Office regulation', text, 'document', 'regulation'],
      ['Регламент роботи', text, 'document', 'regulation'],
      ['Hiring procedure', text, 'document', 'procedure'],
      ['Процедура найму', text, 'document', 'procedure'],
      ['Sales book', text, 'document', 'book'],
      ['Книга продажів', text, 'document', 'book'],
      ['Article on prices', text, 'document', 'article'],
      ['Стаття про ціни', text, 'document', 'article'],
      ['Кошторис', text, 'document', null],
      ['Report on hiring procedure', text, 'document', null],
      ['Логотип', png, 'image', null],
      ['Прошивка', Buffer.from([0, 1, 2, 3, 0xff, 0xfe, 0, 9]), 'file', null],
    ];
    const files: Uploaded[] = [];
    for (const [name, bytes, type] of cases) files.push(await put(master, `${name} ${word()}.${type === 'image' ? 'png' : type === 'file' ? 'bin' : 'txt'}`, bytes));
    for (const [i, [name, , type, subtype]] of cases.entries()) {
      if (type === 'document') await textReady(master, files[i]!);
      await expect.poll(() => kindOf(master, files[i]!.id), { message: `«${name}»: не тот тип`, timeout: 30_000, intervals: [1_000, 3_000] }).toEqual({ type, subtype });
    }
  });
});

test('Т16.48: в коробке у документа пять подтипов; Мастер добавляет и переименовывает подтип без сборки, вещь остаётся с ним; повтор названия и не-Мастер — отказ, удаления нет', async ({ browser, page }) => {
  await withPeople(browser, page, async (master) => {
    const box = (await documentSubtypes(page)).filter((s) => s.builtin);
    expect(box.map((s) => s.code).sort(), 'в коробке не пять подтипов').toEqual(['article', 'book', 'procedure', 'regulation', 'report']);
    for (const s of box) for (const lang of ['en', 'uk'] as const) expect(s.names[lang]?.trim().length, `${s.code}: нет названия ${lang}`).toBeGreaterThan(0);

    const m = word();
    const add = (who: Page, names: unknown) => browserFetch(who, SUBTYPES_API, { method: 'POST', ...json({ names }) });
    const refused = await add(page, { en: `Memo ${m}`, uk: `Записка ${m}` });
    expect(refused.status, 'подтип завёл не Мастер').toBe(403);
    const made = await add(master, { en: `Memo ${m}`, uk: `Записка ${m}` });
    expect(made.status, `подтип не добавлен (${made.text.slice(0, 200)})`).toBe(201);
    const { code } = parse<Subtype>(made);
    expect((await add(master, { en: `memo ${m}`, uk: `Інша ${m}` })).status, 'повтор названия в другом регистре принят').toBe(409);
    expect((await add(master, { en: `Only ${m}` })).status, 'подтип без украинского названия принят').toBe(400);

    // Название добавленного подтипа узнаётся в имени файла целиком.
    const file = await put(master, `Записка ${m} о ценах.txt`, 'просто строка');
    await textReady(master, file);
    await expect.poll(() => kindOf(master, file.id), { message: 'добавленный подтип не узнан', timeout: 30_000, intervals: [1_000, 3_000] }).toEqual({ type: 'document', subtype: code });

    const rename = (who: Page) => browserFetch(who, `${SUBTYPES_API}/${code}`, { method: 'PATCH', ...json({ names: { uk: `Нотатка ${m}` } }) });
    expect((await rename(page)).status, 'подтип переименовал не Мастер').toBe(403);
    expect((await rename(master)).status, 'подтип не переименован').toBe(200);
    expect((await documentSubtypes(page)).find((s) => s.code === code)?.names, 'переименование не видно другому').toEqual({ en: `Memo ${m}`, uk: `Нотатка ${m}` });
    expect(await kindOf(master, file.id), 'после переименования вещь потеряла подтип').toEqual({ type: 'document', subtype: code });
    expect((await browserFetch(master, `${SUBTYPES_API}/${code}`, { method: 'DELETE' })).status, 'подтип можно удалить').toBe(405);
  });
});
