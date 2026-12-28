import { randomUUID } from 'node:crypto';
import type { Browser, Locator, Page } from '@playwright/test';
import { expect, test } from '../../support/test';
import { browserFetch, type BrowserResponse } from '../stage1/support/browser-api';
import { ensureInstalled } from '../stage1/support/install';
import { invitedPerson, masterPage, signInAsInvitedUser } from '../stage1/support/people';
import { CATEGORIES_API, THINGS_API } from '../stage2/support/paths';
import { createChatApi, ensurePersonalKey, json, parse } from '../stage3/support/llm';
import { docx, pdf } from './support/documents';
import { TELLS, thingPage, uploadOk, uploadToBase, type Uploaded } from './support/files';
import { allowUpload, idOf } from './support/roles';
import { eicar } from './support/threats';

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

test('Т16.48: в коробке у документа пять подтипов; Мастер добавляет и переименовывает подтип без сборки, вещь остаётся с ним; повтор названия и не-Мастер — отказ', async ({ browser, page }) => {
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
  });
});

// Удаление подтипа, сервер (карточка 5.29, #433): договор 8037128034, решение тимлида 8037141353, объём — #421, 8037142137. Само удаление —
// решение координатора (Т16.48). Открытое предложение агента — stage3/chat.spec.ts; подтип из коробки вернуть нельзя, поэтому его удаляет
// тест на своей установке, stage1/two-installs.spec.ts. Гонка с загрузкой и сбой журнала — тесты разработчика. Пометка «5.29».
const subtypeApi = (code: string, things?: number) => `${SUBTYPES_API}/${code}${things === undefined ? '' : `?things=${things}`}`;
const dropSubtype = (page: Page, code: string, things?: number) => browserFetch(page, subtypeApi(code, things), { method: 'DELETE' });

function expectRefusal(res: BrowserResponse, status: number, body: Record<string, unknown>, what: string): void {
  expect({ status: res.status, body: parse<unknown>(res) }, what).toEqual({ status, body });
}

/** Новый подтип и документы с ним: название подтипа узнаётся в имени файла. */
async function subtypeWith(master: Page, documents: number): Promise<{ names: { en: string; uk: string }; code: string; files: Uploaded[]; text: string }> {
  const m = word();
  const [names, text] = [{ en: `Waybill ${m}`, uk: `Накладна ${m}` }, `груз ${word()}`];
  const made = await browserFetch(master, SUBTYPES_API, { method: 'POST', ...json({ names }) });
  expect(made.status, `подтип не добавлен (${made.text.slice(0, 200)})`).toBe(201);
  const { code } = parse<Subtype>(made);
  const files: Uploaded[] = [];
  for (let i = 1; i <= documents; i++) files.push(await put(master, `Накладна ${m} номер ${i}.txt`, text));
  for (const file of files) {
    await textReady(master, file);
    await expect.poll(() => kindOf(master, file.id), { message: 'добавленный подтип не узнан', timeout: 30_000, intervals: [1_000, 3_000] }).toEqual({ type: 'document', subtype: code });
  }
  return { names, code, files, text };
}

test('Т16.48: Мастер удаляет подтип — без числа вещей или со старым числом отказ называет нынешнее и ничего не меняет, с верным числом подтипа нет; вещи остаются документами без подтипа и находятся, а новый с тем же названием их не возвращает', async ({ browser, page }) => {
  await withPeople(browser, page, async (master) => {
    const { names, code, files, text } = await subtypeWith(master, 2);
    const info = await browserFetch(master, subtypeApi(code));
    expect(info.status, `число вещей подтипа не названо (${info.text.slice(0, 200)})`).toBe(200);
    expect(parse(info), 'о подтипе сказано не то').toEqual({ code, names, builtin: false, count: 2 });

    for (const things of [undefined, 0, 1, 3]) expectRefusal(await dropSubtype(master, code, things), 409, { error: 'has-things', count: 2 }, `удаление с числом ${things}: не отказ с нынешним числом`);
    expect((await documentSubtypes(page)).some((s) => s.code === code), 'отказ удалил подтип').toBe(true);
    for (const file of files) expect(await kindOf(master, file.id), 'отказ снял подтип с вещи').toEqual({ type: 'document', subtype: code });

    expect((await dropSubtype(master, code, 2)).status, 'подтип с верным числом не удалён').toBe(204);
    expect((await documentSubtypes(page)).some((s) => s.code === code), 'удалённый подтип остался в списке').toBe(false);
    for (const file of files) expect(await kindOf(master, file.id), 'вещь удалённого подтипа — не документ без подтипа').toEqual({ type: 'document', subtype: null });
    expect((await search(master, { q: text.split(' ')[1]!, type: 'document' })).ids.sort(), 'документы не находятся по типу и слову').toEqual(files.map((f) => f.id).sort());
    expect((await search(master, { subtype: code })).ids, 'по удалённому подтипу что-то находится').toEqual([]);
    expectRefusal(await dropSubtype(master, code, 0), 404, { error: 'not-found' }, 'второе удаление');
    expectRefusal(await browserFetch(master, subtypeApi(code)), 404, { error: 'not-found' }, 'число вещей удалённого подтипа');

    const again = await browserFetch(master, SUBTYPES_API, { method: 'POST', ...json({ names }) });
    expect(again.status, `освободившееся название не принято (${again.text.slice(0, 200)})`).toBe(201);
    const fresh = parse<Subtype>(again).code;
    expect(parse(await browserFetch(master, subtypeApi(fresh))), 'у нового подтипа с тем же названием есть вещи').toMatchObject({ count: 0 });
    for (const file of files) expect(await kindOf(master, file.id), 'прежняя вещь перешла к новому подтипу').toEqual({ type: 'document', subtype: null });
    expect((await dropSubtype(master, fresh)).status, 'подтип без вещей не удалился без числа').toBe(204);
  });
});

test('Т16.48: число вещей подтипа и удаление — только Мастеру; у остальных отказ, и подтип с вещью на месте', async ({ browser, page }) => {
  await withPeople(browser, page, async (master) => {
    const { code, files } = await subtypeWith(master, 1);
    expectRefusal(await browserFetch(page, subtypeApi(code)), 403, { error: 'forbidden' }, 'число вещей не Мастеру');
    for (const things of [undefined, 1]) expectRefusal(await dropSubtype(page, code, things), 403, { error: 'forbidden' }, `удаление не Мастером, число ${things}`);
    expect((await documentSubtypes(page)).some((s) => s.code === code), 'отказ удалил подтип').toBe(true);
    expect(await kindOf(master, files[0]!.id), 'отказ снял подтип с вещи').toEqual({ type: 'document', subtype: code });
    expect((await dropSubtype(master, code, 1)).status, 'Мастер не удалил подтип').toBe(204);
  });
});

// --- Экран «База знаний» и читалка (5.12) ---
// Экраны, метки и перечень (а)–(к) — #279, 7952103763; решение тимлида — 7952121974. Роль без права на загрузку — в
// roles.spec.ts, сообщение чата — в stage3/chat.spec.ts. Запертое личное сервера проверено в two-installs (5.11), здесь
// экран получает тот же ответ подменой. Пометка «5.12».

const KNOWLEDGE = '/home/knowledge';
const READER = `${KNOWLEDGE}/read`;
const rowOf = (page: Page, id: string): Locator => page.locator(`[data-testid="base-item"][data-id="${id}"]`);

async function openKnowledge(page: Page): Promise<void> {
  await page.goto(KNOWLEDGE);
  await expect(page.getByTestId('screen-knowledge'), 'нет экрана «База знаний»').toBeVisible({ timeout: 15_000 });
}

async function findOnScreen(page: Page, words: string): Promise<void> {
  await openKnowledge(page);
  await page.getByTestId('base-search').fill(words);
  await page.getByTestId('base-search-submit').click();
}

/** Файл уже в базе и разобран. */
async function ready(page: Page, name: string, bytes: Buffer | string): Promise<Uploaded> {
  const file = await put(page, name, bytes);
  await textReady(page, file);
  return file;
}

/** Открыть документ в читалке и вернуть его область. */
async function read(page: Page, id: string): Promise<Locator> {
  await page.goto(`${READER}/${id}`);
  const doc = page.getByTestId('reader-doc');
  await expect(doc, 'документ в читалке не открылся').toBeVisible({ timeout: 15_000 });
  return doc;
}

const noSideScroll = async (page: Page, what: string) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${what}: страница шире экрана, есть боковая прокрутка`).toBeLessThanOrEqual(1);

test('Т04.05, Т16.09: файл загружают в базу на экране с категорией и видимостью — он в списке и открывается; пойманный проверкой просто «не загрузился», о проверке ни слова', async ({ browser, page }) => {
  await withPeople(browser, page, async (master) => {
    const w = word();
    const into = await category(master, `Экран: загрузка ${w}`);
    await openKnowledge(master);
    await master.getByTestId('base-upload').click();
    await expect(master.getByTestId('base-upload-form'), 'окно загрузки не открылось').toBeVisible();
    await master.getByTestId('base-upload-input').setInputFiles({ name: `Договор ${w}.txt`, mimeType: 'text/plain', buffer: Buffer.from('условия') });
    await master.locator(`[data-testid="base-upload-category"][data-id="${into}"]`).check();
    await master.getByTestId('base-upload-visibility').selectOption('hidden');
    await master.getByTestId('base-upload-submit').click();
    await expect(master.getByTestId('base-upload-done'), 'не сказано, что файл в базе').toBeVisible({ timeout: 60_000 });
    const [made] = (await search(master, { q: w })).items;
    expect(made, 'файл лёг в базу не так, как выбрано на экране').toMatchObject({ title: `Договор ${w}.txt`, categoryIds: [into], visibility: 'hidden' });
    await master.getByTestId('base-upload-open').click();
    await expect(master, 'загруженное открылось не на своей странице').toHaveURL(new RegExp(`${thingPage(made!.id)}$`));
    await expect(master.locator('body'), 'на странице вещи нет её названия').toContainText(`Договор ${w}.txt`);

    await openKnowledge(master);
    await expect(rowOf(master, made!.id), 'загруженного нет в списке без слов').toBeVisible({ timeout: 15_000 });

    // Загружает не Мастер: для него пойманное и обычный сбой неразличимы (Т17.24).
    await openKnowledge(page);
    await page.getByTestId('base-upload').click();
    await page.getByTestId('base-upload-input').setInputFiles({ name: `Пойманный ${w}.txt`, mimeType: 'text/plain', buffer: eicar() });
    await page.getByTestId('base-upload-submit').click();
    await expect(page.getByTestId('base-upload-error'), 'пойманный файл: нет «не загрузился»').toBeVisible({ timeout: 60_000 });
    expect(await page.locator('body').innerText(), 'на экране сказано о проверке').not.toMatch(TELLS);
  });
});

test('Т04.03, Т11.23, Т16.38: слово из текста находит файл с отрывком; закрытую вещь видно только названием, с пометкой и просьбой о доступе; скрытой нет даже по точному названию', async ({ browser, page }) => {
  await withPeople(browser, page, async (master) => {
    const [w, inside] = [word(), word()];
    const own = await ready(page, `Смета ${w}.txt`, `Плитка ${inside} по списку`);
    const closed = await ready(master, `Закрытый ${w}.txt`, `внутри ${inside}`);
    await patch(master, closed.id, { visibility: 'public' });
    const hidden = await ready(master, `Скрытый ${w}.txt`, 'внутри');
    await patch(master, hidden.id, { visibility: 'hidden' });

    await findOnScreen(page, inside);
    await expect(rowOf(page, own.id).getByTestId('base-item-snippet'), 'в отрывке нет найденного слова').toContainText(inside, { timeout: 15_000 });
    await expect(page.getByTestId('base-item'), 'по слову из текста найдено и закрытое').toHaveCount(1);

    await findOnScreen(page, w);
    await expect(rowOf(page, closed.id), 'закрытая вещь не найдена по названию').toHaveAttribute('data-access', 'false', { timeout: 15_000 });
    await expect(rowOf(page, closed.id).getByTestId('base-item-closed'), 'нет пометки «закрыто»').toBeVisible();
    await expect(rowOf(page, closed.id).getByTestId('base-item-snippet'), 'у закрытой вещи показан отрывок').toHaveCount(0);
    await expect(rowOf(page, own.id), 'своя вещь помечена закрытой').toHaveAttribute('data-access', 'true');
    await expect(rowOf(page, hidden.id), 'найдена скрытая вещь').toHaveCount(0);
    await rowOf(page, closed.id).getByTestId('base-item-link').click();
    await expect(page.getByTestId('no-access'), 'закрытая вещь ведёт не на «нет доступа»').toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('access-ask'), 'нельзя попросить доступ').toBeVisible();

    await findOnScreen(page, hidden.name);
    await expect(page.getByTestId('base-empty'), 'точное название скрытой вещи: не «ничего не нашлось»').toHaveAttribute('data-reason', 'nothing', { timeout: 15_000 });
    await expect(page.getByTestId('base-item'), 'точное название скрытой вещи что-то нашло').toHaveCount(0);
  });
});

test('Т16.35, Т16.37: отбор на экране по типу, подтипу и категории с подкатегорией; вещь без категории находится по типу; «Назад» возвращает тот же отбор, «Сбросить» — всё', async ({ browser, page }) => {
  await withPeople(browser, page, async (master) => {
    const w = word();
    const top = await category(master, `Экран: отбор ${w}`);
    const sub = await category(master, `Экран: вложенная ${w}`, top);
    const report = await ready(master, `Report ${w}.txt`, 'без слов о типе');
    const plain = await ready(master, `Кошторис ${w}.txt`, 'без слов о типе');
    await patch(master, plain.id, { categoryIds: [sub] });
    const other = await artifact(master, `Запись ${w}`, { categoryIds: [top] });
    const ids = async () => (await master.getByTestId('base-item').evaluateAll((all) => all.map((e) => e.getAttribute('data-id')))).sort();
    const shown = (expected: string[], what: string) => expect.poll(ids, { message: `${what}: на экране не те вещи`, timeout: 15_000 }).toEqual([...expected].sort());
    const field = (name: string) => master.getByTestId(`base-filter-${name}`);

    await findOnScreen(master, w);
    await shown([report.id, plain.id, other], 'без отбора');
    await field('type').selectOption('document');
    await shown([report.id, plain.id], 'тип «документ», одна из вещей без категории');
    await field('subtype').selectOption('report');
    await shown([report.id], 'подтип «отчёт»');
    await rowOf(master, report.id).getByTestId('base-item-link').click();
    await expect(master.getByTestId('screen-knowledge'), 'вещь не открылась').toHaveCount(0, { timeout: 15_000 });
    await master.goBack();
    await shown([report.id], 'после «Назад»');
    await expect(field('type'), 'после «Назад» отбор сброшен').toHaveValue('document');
    await expect(field('subtype'), 'после «Назад» подтип сброшен').toHaveValue('report');

    await findOnScreen(master, w);
    await field('category').selectOption(top);
    await shown([plain.id, other], 'категория с подкатегорией');
    await field('category').selectOption(sub);
    await shown([plain.id], 'подкатегория');
    await field('from').fill(date(2));
    await expect(master.getByTestId('base-empty'), 'отбор ничего не дал: не сказано').toHaveAttribute('data-reason', 'nothing', { timeout: 15_000 });
    await master.getByTestId('base-reset').click();
    await expect(field('category'), '«Сбросить» оставило категорию').toHaveValue('');
    await expect(field('from'), '«Сбросить» оставило дату').toHaveValue('');
    await expect(master.getByTestId('base-item').first(), 'после «Сбросить» список пуст').toBeVisible({ timeout: 15_000 });
  });
});

test('Т04.04, Т04.34, Т16.03: документ стоит в разделе читалки по своему подтипу, а без подходящего — в «Других документах», и читается — видны источник, дата и автор; PDF на широком экране файлом, на телефоне текстом, а скан — «прочитать не получилось»; DOCX текстом', async ({ browser, page }) => {
  await withPeople(browser, page, async (master) => {
    const [w, inside] = [word(), word()];
    const { email } = await invitedPerson(browser);
    const rule = await ready(page, `Регламент ${w}.txt`, `Порядок ${inside}`);
    const report = await ready(page, `Report ${w}.docx`, docx(`Totals ${inside}`));
    const book = await ready(page, `Sales book ${w}.pdf`, pdf(`Chapter ${inside}`));
    const scan = await put(page, `Скан ${w}.pdf`, pdf(' '));
    await expect.poll(async () => parse<Item>(await card(page, scan.id)).text, { message: 'скан не обработан', timeout: 60_000, intervals: [1_000, 3_000] }).not.toBe('pending');

    await page.goto(READER);
    await expect(page.getByTestId('screen-reader'), 'читалка не открылась').toBeVisible({ timeout: 15_000 });
    const section = (code: string) => page.locator(`[data-testid="reader-section"][data-code="${code}"]`);
    const item = (id: string) => page.locator(`[data-testid="reader-item"][data-id="${id}"]`);
    for (const code of ['regulation', 'procedure', 'book', 'article']) await expect(section(code), `нет раздела ${code}`).toHaveCount(1);
    await section('procedure').click();
    await expect(item(rule.id), 'регламент стоит в «Процедурах»').toHaveCount(0);
    await section('regulation').click();
    await expect(item(rule.id), 'регламента нет в своём разделе').toBeVisible({ timeout: 15_000 });
    // «Отчёт» среди четырёх разделов не значится: место — «Другие документы» (Т04.34; #279, 7964692284).
    await section('other').click();
    await expect(item(report.id), 'документа без своего раздела нет в «Других документах»').toBeVisible({ timeout: 15_000 });
    await expect(item(rule.id), 'регламент стоит и в «Других документах»').toHaveCount(0);
    await section('regulation').click();
    await item(rule.id).click();
    const doc = page.getByTestId('reader-doc');
    await expect(doc.getByTestId('reader-text'), 'документ не читается').toContainText(inside, { timeout: 15_000 });
    const meta = page.getByTestId('reader-meta');
    await expect(meta, 'над документом не сказано, откуда он').toContainText(/base|баз/i);
    await expect(meta, 'над документом нет даты').toContainText(String(new Date().getFullYear()));

    await expect(await read(page, book.id), 'PDF на широком экране').toHaveAttribute('data-view', 'pdf');
    await expect(page.getByTestId('reader-frame'), 'PDF не показан файлом').toBeVisible();
    await expect(await read(page, report.id), 'DOCX показан не текстом').toHaveAttribute('data-view', 'text');
    await expect(page.getByTestId('reader-text'), 'текста DOCX нет').toContainText(inside);
    // Своё подписано «вы», чужое — автором.
    await read(master, rule.id);
    await expect(master.getByTestId('reader-meta'), 'над чужим документом нет автора').toContainText(email);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(await read(page, book.id), 'PDF на телефоне').toHaveAttribute('data-view', 'text');
    await expect(page.getByTestId('reader-text'), 'текста PDF нет').toContainText(inside);
    await expect(await read(page, scan.id), 'скан без текста').toHaveAttribute('data-view', 'none');
    await expect(page.getByTestId('reader-download'), 'скан нельзя скачать').toBeVisible();
  });
});

test('Т04.03: личное заперто — на экране сказано, что по нему не искали, а рабочее находится', async ({ browser, page }) => {
  await withPeople(browser, page, async () => {
    const w = word();
    const file = await put(page, `Рабочий ${w}.txt`, 'текст');
    await openKnowledge(page);
    await expect(page.getByTestId('base-personal'), 'хранилище открыто, а сказано обратное').toHaveCount(0);
    await page.route(/\/api\/base\?/, async (route) => {
      const res = await route.fetch();
      await route.fulfill({ response: res, json: { ...((await res.json()) as object), personal: 'locked' } });
    });
    await findOnScreen(page, w);
    await expect(page.getByTestId('base-personal'), 'не сказано, что по личному не искали').toHaveAttribute('data-state', 'locked', { timeout: 15_000 });
    await expect(rowOf(page, file.id), 'рабочий файл не показан').toBeVisible();
  });
});

test('Т04.03, Т04.04: на телефоне 390 px по-украински список, загрузка и читалка — без боковой прокрутки', async ({ browser, page }) => {
  await withPeople(browser, page, async () => {
    const file = await ready(page, `Регламент ${word()} ${'дуже-довга-назва-без-пробілів-'.repeat(4)}.txt`, `${'довгийрядокбезпробілів'.repeat(20)}`);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.route('**/api/me', async (route) => {
      const res = await route.fetch();
      await route.fulfill({ response: res, json: { ...((await res.json()) as object), language: 'uk' } });
    });
    await openKnowledge(page);
    await expect.poll(() => page.evaluate(() => document.documentElement.lang), { message: 'страница не по-украински' }).toBe('uk');
    await expect(rowOf(page, file.id), 'файла нет в списке').toBeVisible({ timeout: 15_000 });
    await noSideScroll(page, 'список');
    await page.getByTestId('base-upload').click();
    await expect(page.getByTestId('base-upload-form')).toBeVisible();
    await noSideScroll(page, 'загрузка');
    await expect(await read(page, file.id)).toHaveAttribute('data-view', 'text');
    await noSideScroll(page, 'читалка');
  });
});

// --- Экран «Типы документов» (5.13) ---
// Метки и перечень (з), (и), (к) — #280, 7952104215; решение тимлида — 7952122407. Пометка «5.13».

test('Т16.48: Мастер на экране добавляет и переименовывает подтип — он есть в отборе базы, у вещи новое название; занятое название не принято, в журнале название, а не код; не Мастеру экран закрыт', async ({ browser, page }) => {
  await withPeople(browser, page, async (master) => {
    const SCREEN = '/system/types';
    const m = word();
    const open = async () => {
      await master.goto(SCREEN);
      await expect(master.getByTestId('screen-types'), 'экран «Типы документов» не открылся').toBeVisible({ timeout: 15_000 });
    };
    const add = async (en: string, uk: string) => {
      await master.getByTestId('subtype-add-en').fill(en);
      await master.getByTestId('subtype-add-uk').fill(uk);
      await master.getByTestId('subtype-add').click();
    };
    await open();
    await expect(master.locator('[data-testid="subtype"][data-builtin="true"]'), 'из коробки не пять подтипов').toHaveCount(5);
    await add(`Memo ${m}`, `Записка ${m}`);
    await expect.poll(async () => (await documentSubtypes(master)).some((s) => s.names.en === `Memo ${m}`), { message: 'подтип не добавлен' }).toBe(true);
    const { code } = (await documentSubtypes(master)).find((s) => s.names.en === `Memo ${m}`)!;
    const row = master.locator(`[data-testid="subtype"][data-code="${code}"]`);
    await expect(row, 'добавленного подтипа нет в списке').toBeVisible();
    await add(`Memo ${m}`, `Інша ${m}`);
    await expect(master.getByTestId('subtype-error'), 'занятое название: нет причины').toHaveAttribute('data-error', 'name-taken');

    const file = await ready(master, `Записка ${m} о ценах.txt`, 'просто строка');
    await expect.poll(() => kindOf(master, file.id), { message: 'добавленный подтип не узнан', timeout: 30_000 }).toEqual({ type: 'document', subtype: code });
    await open();
    await row.getByTestId('subtype-rename').click();
    await row.getByTestId('subtype-name-en').fill(`Note ${m}`);
    await row.getByTestId('subtype-name-uk').fill(`Нотатка ${m}`);
    await row.getByTestId('subtype-save').click();
    await expect.poll(async () => (await documentSubtypes(master)).find((s) => s.code === code)?.names, { message: 'подтип не переименован' }).toEqual({ en: `Note ${m}`, uk: `Нотатка ${m}` });

    const renamed = new RegExp(`(Note|Нотатка) ${m}`);
    await master.goto(thingPage(file.id));
    await expect(master.getByTestId('thing-type'), 'у вещи не новое название подтипа').toContainText(renamed, { timeout: 15_000 });
    await openKnowledge(master);
    await master.getByTestId('base-filter-type').selectOption('document');
    await expect(master.getByTestId('base-filter-subtype').locator(`option[value="${code}"]`), 'подтипа нет в отборе базы').toHaveText(renamed);

    await master.goto('/system/journal');
    await master.getByTestId('journal-filter-what').selectOption('subtype.changed');
    const entry = master.locator('[data-testid="journal-entry"][data-action="subtype.changed"]').first();
    await entry.click({ timeout: 15_000 });
    const detail = master.getByTestId('journal-detail');
    await expect(detail, 'в записи журнала нет названия подтипа').toContainText(renamed);
    expect(`${await entry.innerText()} ${await detail.innerText()}`.includes(code), 'в журнале код подтипа вместо названия').toBe(false);

    await master.setViewportSize({ width: 390, height: 844 });
    await open();
    await noSideScroll(master, 'типы документов на телефоне');

    await page.goto(SCREEN);
    await expect(page, 'не Мастера не увело на главный экран').toHaveURL(/\/home$/, { timeout: 15_000 });
    await expect(page.getByTestId('screen-types'), 'экран открыт не Мастеру').toHaveCount(0);
  });
});
