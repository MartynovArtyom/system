// План задачи в чате (карточка 6.46; Т07.22, Т07.27, Т07.31). Адреса плана подменены по договору
// #320 7982128999; остальное — настоящий сервер с заглушкой входа и собранный интерфейс.
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser, Page, Route } from '@playwright/test';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHandler } from '../../server/src/app';
import { stubWhoAmI } from '../../server/src/whoami-stub.test';
import { ApiError, type FinishedTask, type Task, type TaskItem, type TasksPage } from './api';
import { entry } from './i18n';
import { badChange, changesOf, draftOf, editItem, emptied, FIELD_REASONS, flat, moveItem, newItem, readShare, rebase, spot, TASK_ERRORS, TASK_STATUSES } from './task-model';
import { launchWarmBrowser } from './test-browser';

const AT = '2026-12-23T08:00:00.000Z';
const CHAT = 'c0000000-0000-4000-8000-000000000001';
const item = (path: string, deliverable: string | null, more: Partial<TaskItem> = {}): TaskItem => ({
  path,
  status: 'filling',
  deliverable,
  doneWhen: null,
  doneWhenDefault: true,
  result: null,
  byPerson: [],
  closed: [],
  items: [],
  ...more,
});
const task = (more: Partial<Task> = {}): Task => ({
  number: 3,
  version: 7,
  status: 'working',
  current: '2',
  editable: ['aim', 'deliverable', 'doneWhen', 'plan'],
  given: {
    messages: [{ id: 'm-1', seq: 1, text: 'Сделай отчёт по продажам' }],
    forwarded: [{ messageId: 'm-1', start: 40, length: 300 }],
    materials: [
      { closed: false, fileId: 'f-1', name: 'продажи.txt', scope: 'весь', need: 'all', read: { done: 60, total: 100 } },
      { closed: false, fileId: 'f-2', name: null, scope: 'глава 2', need: null, read: null },
    ],
  },
  aim: 'Понять, где просели',
  deliverable: 'Отчёт на страницу',
  doneWhen: null,
  doneWhenDefault: true,
  result: null,
  byPerson: [],
  closed: [],
  items: [item('1', 'Собрать цифры', { status: 'done', result: 'Таблица в ответе' }), item('2', 'Сравнить месяцы', { status: 'working', items: [item('2.1', 'Ноябрь')] }), item('3', 'Написать вывод')],
  ...more,
});

describe('план без экрана', () => {
  it('состав прежний — set только по изменённым местам; пробелы по краям правкой не считаются', () => {
    const t = task();
    const d = draftOf(t);
    expect(changesOf(t, { ...d, aim: ` ${d.aim} ` })).toEqual({ changes: [], where: [] });
    d.doneWhen = 'Понравилось директору';
    d.items = editItem(d.items, '2.1', (x) => ({ ...x, deliverable: 'Октябрь', doneWhen: 'есть сумма' }));
    expect(changesOf(t, d)).toEqual({
      changes: [
        { op: 'set', path: '', doneWhen: 'Понравилось директору' },
        { op: 'set', path: '2.1', deliverable: 'Октябрь', doneWhen: 'есть сумма' },
      ],
      where: ['', '2.1'],
    });
  });

  it('очищенный признак готовности уходит как null', () => {
    const t = task({ doneWhen: 'до пятницы', doneWhenDefault: false });
    expect(changesOf(t, { ...draftOf(t), doneWhen: ' ' }).changes).toEqual([{ op: 'set', path: '', doneWhen: null }]);
  });

  it('состав другой — план целиком: у прежних keep и только изменённое, подпункты названы, лишь когда изменились', () => {
    const t = task();
    const d = draftOf(t);
    d.items = moveItem(editItem(d.items, '1', (x) => ({ ...x, deliverable: 'Собрать всё' })), '3', -1);
    const added = { ...newItem(), deliverable: 'Отправить' };
    d.items = [...d.items, added];
    expect(changesOf(t, d).changes).toEqual([
      { op: 'plan', path: '', items: [{ keep: '1', deliverable: 'Собрать всё' }, { keep: '3' }, { keep: '2' }, { deliverable: 'Отправить' }] },
    ]);
    // Признак готовности в состав плана не входит: уходит следом, по новому месту пункта.
    const marked = { ...d, items: editItem(editItem(d.items, '2.1', (x) => ({ ...x, doneWhen: 'есть сумма' })), added.key, (x) => ({ ...x, doneWhen: 'ушло' })) };
    expect(changesOf(t, marked)).toEqual({
      changes: [changesOf(t, d).changes[0], { op: 'set', path: '3.1', doneWhen: 'есть сумма' }, { op: 'set', path: '4', doneWhen: 'ушло' }],
      where: ['plan', '2.1', added.key],
    });
    d.items = editItem(d.items, '2.1', () => null);
    expect(changesOf(t, d).changes[0]).toMatchObject({ items: [{}, {}, { keep: '2', items: [] }, {}] });
  });

  it('пустым не бывает «что отдать»; место, которое и было пустым, не ошибка', () => {
    const t = task({ aim: null });
    const d = draftOf(t);
    d.deliverable = '';
    const added = newItem();
    d.items = [...editItem(d.items, '3', (x) => ({ ...x, deliverable: ' ' })), added];
    expect(emptied(t, d)).toEqual([spot('', 'deliverable'), spot('3', 'deliverable'), spot(added.key, 'deliverable')]);
  });

  it('план изменил агент: нетронутое — новое, тронутое — человека; спор назван, только когда изменили оба', () => {
    const t = task();
    const d = { ...draftOf(t), aim: 'Моё зачем' };
    const quiet = rebase(t, d, task({ version: 8, deliverable: 'Отчёт на две страницы', items: [item('1', 'Другой пункт')] }));
    expect(quiet.clash).toEqual([]);
    expect(quiet.draft).toMatchObject({ aim: 'Моё зачем', deliverable: 'Отчёт на две страницы', items: [{ deliverable: 'Другой пункт' }] });
    expect(rebase(t, d, task({ version: 8, aim: 'Зачем агента' }))).toMatchObject({ clash: ['aim'], draft: { aim: 'Моё зачем' } });
  });

  it('агент только продвинулся по пунктам — правка пунктов остаётся без спора', () => {
    const t = task();
    const d = { ...draftOf(t), items: editItem(draftOf(t).items, '3', (x) => ({ ...x, deliverable: 'Вывод и совет' })) };
    const fresh = task({ version: 9, items: t.items.map((i) => ({ ...i, status: 'done' as const })) });
    const r = rebase(t, d, fresh);
    expect(r.clash).toEqual([]);
    expect(changesOf(fresh, r.draft).changes).toEqual([{ op: 'set', path: '3', deliverable: 'Вывод и совет' }]);
  });

  it('состав изменили оба: прежние пункты узнаются по тексту, неузнанный уходит новым и не берёт чужой результат', () => {
    const t = task();
    const d = { ...draftOf(t), items: editItem(draftOf(t).items, '3', (x) => ({ ...x, deliverable: 'Вывод и совет' })) };
    const fresh = task({ version: 9, items: [item('1', 'Проверить источник'), item('2', 'Собрать цифры'), item('3', 'Написать вывод')] });
    const r = rebase(t, d, fresh);
    expect(r.clash).toEqual(['plan']);
    expect(changesOf(fresh, r.draft).changes).toEqual([
      { op: 'plan', path: '', items: [{ keep: '2' }, { deliverable: 'Сравнить месяцы', items: [{ deliverable: 'Ноябрь' }] }, { keep: '3', deliverable: 'Вывод и совет' }] },
    ]);
  });

  it('причина отказа стоит у своего поля; внутри плана пункт назван местом', () => {
    const t = task();
    const d = draftOf(t);
    const bad = (body: object): ApiError => new ApiError(400, 'bad-change', undefined, undefined, undefined, undefined, undefined, body);
    expect(badChange(bad({ change: 1, reason: 'order', field: 'deliverable' }), ['', '2.1'], d)).toEqual({ at: '2.1:deliverable', reason: 'order' });
    expect(badChange(bad({ change: 0, reason: 'too-many-items' }), ['plan'], d)).toEqual({ at: 'plan', reason: 'too-many-items' });
    const inPlan = (item: unknown): unknown => badChange(bad({ change: 0, reason: 'too-long', field: 'deliverable', item }), ['plan'], d)?.at;
    expect([inPlan([2]), inPlan([1, 0]), inPlan([9]), inPlan(undefined)]).toEqual(['3:deliverable', '2.1:deliverable', 'plan', 'plan']);
    d.items = editItem(d.items, '3', (x) => ({ ...x, closed: ['deliverable'] }));
    expect(inPlan([2])).toBe('plan');
    expect(badChange(new ApiError(404, 'not-found'), [], d)).toBeNull();
  });

  it('прочитанное: часть не выдаётся ни за целое, ни за ничего', () => {
    expect(readShare(null).state).toBe('none');
    expect(readShare('all').state).toBe('all');
    expect(readShare({ done: 1, total: 100_000 })).toEqual({ state: 'part', percent: 1 });
    expect(readShare({ done: 99_999, total: 100_000 })).toEqual({ state: 'part', percent: 99 });
    expect(readShare({ done: 5, total: 5 }).state).toBe('all');
  });

  it('у каждого статуса, отказа и причины текст на EN и UK', () => {
    const keys = [...TASK_STATUSES.map((s) => `taskStatus_${s}` as const), ...TASK_ERRORS.map((e) => `taskError_${e}` as const), ...FIELD_REASONS.map((r) => `taskReason_${r}` as const)];
    for (const k of keys) for (const l of ['en', 'uk'] as const) expect(entry(k)[l].trim()).not.toBe('');
  });
});

let outDir: string;
let server: Server;
let base: string;
let browser: Browser;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'web-task-plan-'));
  await build({ root: fileURLToPath(new URL('..', import.meta.url)), logLevel: 'error', build: { outDir, emptyOutDir: true } });
  server = createServer(createHandler('0123456789abcdef0123456789abcdef01234567', async () => true, undefined, { webDir: outDir, whoAmI: stubWhoAmI }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await launchWarmBrowser(base);
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((r) => server?.close(() => r()));
  rmSync(outDir, { recursive: true, force: true });
});

interface Answer {
  status: number;
  body: unknown;
}
class FakeTasks {
  page: TasksPage = { tasks: [task()], finished: [], more: false, canEdit: true, closed: false, tasksRevision: 0 };
  /** Вместо плана — отказ. */
  fail: Answer | null = null;
  older: FinishedTask[] = [];
  one: Task | null = null;
  answers: (() => Answer)[] = [];
  patches: unknown[] = [];
  /** Адреса чтения плана и «что нового» по порядку. */
  reads: string[] = [];
  plan: 'on' | 'no-tools' = 'on';
  canSend = true;
  streaming = false;
  /** Что меняется на сервере, когда сообщение пришло. */
  onSend: () => void = () => undefined;
  /** Ответы «что нового», пока агент пишет; последний — «готово». */
  updates: (() => object | Promise<object>)[] = [];

  async run(work: (page: Page) => Promise<void>, viewport?: { width: number; height: number }): Promise<void> {
    const context = await browser.newContext(viewport ? { viewport } : {});
    try {
      await context.addCookies([{ name: 'system-stub-user', value: 'master:p-master', url: base }]);
      await context.route(/\/api\/(chats|agents|llm-connections|notifications|me\/llm-connections)(\/.*)?(\?.*)?$/, (route) => this.handle(route));
      const page = await context.newPage();
      page.setDefaultTimeout(4_000);
      await page.goto(`${base}/cabinet/comp/chats/${CHAT}`);
      await page.getByTestId('chat-page').waitFor();
      await work(page);
    } finally {
      await context.close();
    }
  }

  private async handle(route: Route): Promise<void> {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const json = (status: number, b: unknown): Promise<void> => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) });
    if (path.startsWith('/api/notifications')) return json(200, path.endsWith('/counters') ? { answers: 0, system: 0 } : { notifications: [], nextCursor: null });
    if (path.startsWith('/api/agents')) return json(200, { agents: [] });
    if (path.endsWith('/llm-connections')) return json(200, { store: 'open', connections: [] });
    if (path === '/api/chats') return json(200, { chats: [], nextCursor: null, titlesLocked: false });
    if (path.includes('/tasks')) {
      if (req.method() === 'PATCH') {
        this.patches.push(req.postDataJSON());
        const a = this.answers.shift()?.() ?? { status: 500, body: { error: 'error' } };
        return json(a.status, a.body);
      }
      this.reads.push(path.slice(path.indexOf('/tasks')) + url.search);
      if (this.fail) return json(this.fail.status, this.fail.body);
      if (!path.endsWith('/tasks')) return this.one ? json(200, { task: this.one, canEdit: true }) : json(404, { error: 'not-found' });
      return json(200, url.searchParams.has('before') ? { ...this.page, tasks: [], finished: this.older, more: false } : this.page);
    }
    if (path.endsWith('/updates')) {
      this.reads.push(`/updates${url.search}`);
      await new Promise((r) => setTimeout(r, 20));
      const more = (await this.updates.shift()?.()) ?? { status: 'done' };
      return json(200, { position: 7, text: 'Готово.', status: 'streaming', errorReason: null, provider: 'openai', model: 'm', reset: true, ...more });
    }
    if (path.endsWith('/messages') && req.method() === 'POST') {
      this.onSend();
      return json(202, { person: { id: 'm-3', seq: 3 }, agent: { id: 'm-4', seq: 4, status: 'streaming', provider: 'openai', model: 'm' } });
    }
    if (path.endsWith('/messages')) {
      const m = { status: 'done', errorReason: null, position: 7, provider: 'openai', model: 'm', createdAt: AT };
      const agent = { ...m, id: 'm-2', seq: 2, role: 'agent', status: this.streaming ? 'streaming' : 'done', parts: [{ type: 'text', text: 'Готово.' }] };
      this.streaming = false;
      return json(200, { messages: [agent, { ...m, id: 'm-1', seq: 1, role: 'person', parts: [{ type: 'text', text: 'Сделай отчёт по продажам' }] }], nextBefore: null });
    }
    if (path.endsWith('/read')) return json(200, { unread: 0, counters: { answers: 0, system: 0 } });
    return json(200, {
      chat: { id: CHAT, agentId: 'a', title: 'Чат', personal: true, createdAt: AT, lastMessageAt: AT, runningMessageId: null, connectionId: null, model: null, system: null, canSend: this.canSend, tools: true, plan: this.plan },
    });
  }
}
/** Нажать на строку плана: раскрыть или свернуть. */
const unfold = (page: Page): Promise<void> => page.getByTestId('task-plan-toggle').click();
const row = (page: Page, path: string) => page.locator(`[data-testid="task-form-item"][data-path="${path}"]`);

describe('план в чате: чтение', () => {
  it('строка над перепиской называет текущий пункт; внутри — дано, поля, пункты, прочитанное', async () => {
    const fake = new FakeTasks();
    await fake.run(async (page) => {
      expect(await page.getByTestId('task-plan-current').innerText()).toContain('Step 2: Сравнить месяцы');
      expect(await page.getByTestId('task').isVisible()).toBe(false);
      await unfold(page);
      expect(await page.getByTestId('task').getAttribute('data-status')).toBe('working');
      expect(await page.getByTestId('task-word').innerText()).toBe('Сделай отчёт по продажам');
      expect(await page.getByTestId('task-forwarded').getAttribute('href')).toBe(`/cabinet/comp/chats/${CHAT}?message=m-1`);
      expect(await page.getByTestId('task-material').evaluateAll((l) => l.map((x) => [x.getAttribute('data-read'), x.textContent]))).toEqual([
        ['part', 'продажи.txtto be read in full · read: 60%'],
        ['none', 'the file is goneглава 2 · not read yet'],
      ]);
      expect(await page.getByTestId('task-aim').innerText()).toBe('Понять, где просели');
      expect(await page.getByTestId('task-done-when').getAttribute('data-default')).toBe('true');
      expect(await page.getByTestId('task-done-when').innerText()).toContain('in the form that was asked for');
      expect(await page.getByTestId('task-item').evaluateAll((l) => l.map((x) => [x.getAttribute('data-path'), x.getAttribute('data-status'), x.getAttribute('data-current')]))).toEqual([
        ['1', 'done', 'false'],
        ['2', 'working', 'true'],
        ['2.1', 'filling', 'false'],
        ['3', 'filling', 'false'],
      ]);
      expect(await page.getByTestId('task-item-result').innerText()).toBe('Таблица в ответе');
    });
  });

  it('задач нет, адреса нет или личное заперто — в чате ничего нового', async () => {
    const none = new FakeTasks();
    none.page = { ...none.page, tasks: [] };
    const absent = new FakeTasks();
    absent.fail = { status: 404, body: { error: 'not-found' } };
    const locked = new FakeTasks();
    locked.fail = { status: 423, body: { error: 'personal-closed' } };
    for (const fake of [none, absent, locked])
      await fake.run(async (page) => {
        await expect.poll(() => fake.reads.length).toBeGreaterThan(0);
        await page.waitForTimeout(150);
        expect(await page.getByTestId('task-plan').count()).toBe(0);
        expect(await page.getByTestId('chat-message').count()).toBe(2);
      });
  });

  it('не прочитался — причина и «ещё раз»; переписка на месте', async () => {
    const fake = new FakeTasks();
    fake.fail = { status: 500, body: { error: 'error' } };
    await fake.run(async (page) => {
      await unfold(page);
      await page.getByTestId('task-plan-error').waitFor();
      fake.fail = null;
      await page.getByTestId('task-plan-retry').click();
      await page.getByTestId('task').waitFor();
      expect(await page.getByTestId('task-plan-error').count()).toBe(0);
    });
  });

  it('закрытые места — блюром, текста под ним нет; пункт виден; закрыт весь план — так и сказано', async () => {
    const fake = new FakeTasks();
    fake.canSend = false;
    const t = task({ aim: null, closed: ['aim'], editable: [], items: [item('1', null, { closed: ['deliverable'], status: 'done' }), item('2', 'Открытый')] });
    t.given.materials = [{ closed: true }];
    fake.page = { ...fake.page, tasks: [t], canEdit: false };
    await fake.run(async (page) => {
      await unfold(page);
      expect(await page.getByTestId('task-closed-place').evaluateAll((l) => l.map((x) => [x.getAttribute('data-field'), x.textContent]))).toEqual([
        ['material', 'closed to you'],
        ['aim', 'closed to you'],
        ['deliverable', 'closed to you'],
      ]);
      expect(await page.getByTestId('task-item').count()).toBe(2);
      expect(await page.getByTestId('task-edit').count()).toBe(0);
    });
    fake.page = { ...fake.page, tasks: [], closed: true };
    await fake.run(async (page) => {
      await unfold(page);
      expect(await page.getByTestId('task-plan-closed').innerText()).toContain('closed to you');
    });
  });

  it('готовые: раскрыть одну, показать ещё; открытых задач нет — план всё равно виден', async () => {
    const fake = new FakeTasks();
    fake.page = { ...fake.page, tasks: [], finished: [{ number: 2, deliverable: 'Письмо', closed: false }], more: true };
    fake.older = [{ number: 1, deliverable: null, closed: true }];
    fake.one = task({ number: 2, status: 'done', current: null, deliverable: 'Письмо', result: 'В ответе', items: [] });
    await fake.run(async (page) => {
      await unfold(page);
      await page.getByTestId('task-finished-more').click();
      await expect.poll(() => page.getByTestId('task-finished-item').allInnerTexts()).toEqual(['Письмо', 'closed to you']);
      expect(fake.reads).toContain('/tasks?before=2');
      expect(await page.getByTestId('task-finished-more').count()).toBe(0);
      await page.getByTestId('task-finished-item').first().click();
      expect(await page.getByTestId('task-result').innerText()).toBe('В ответе');
      expect(await page.getByTestId('task-edit').count()).toBe(1);
      await page.getByTestId('task-finished-item').first().click();
      await expect.poll(() => page.getByTestId('task').count()).toBe(0);
    });
  });

  it('агент пишет: план перечитан, когда сервер назвал другое число, и когда ответ закончен', async () => {
    const fake = new FakeTasks();
    fake.streaming = true;
    fake.page = { ...fake.page, tasksRevision: 4 };
    let show = (): void => undefined;
    const drawn = new Promise<void>((r) => (show = r));
    const next = task({ version: 8, current: '3' });
    fake.updates = [
      // План прочитан раньше: его число то же, и перечитывать его незачем.
      async () => {
        await drawn;
        return { tasksRevision: 4 };
      },
      () => {
        fake.page = { ...fake.page, tasks: [next], tasksRevision: 5 };
        return { tasksRevision: 5 };
      },
      () => ({ tasksRevision: 5, status: 'done' }),
    ];
    await fake.run(async (page) => {
      await page.getByTestId('task-plan-current').waitFor();
      // В тестах React строит экран дважды, поэтому первые чтения не считаются.
      const plans = (): number => fake.reads.filter((r) => r === '/tasks').length;
      const first = plans();
      show();
      await expect.poll(() => page.getByTestId('task-plan-current').innerText()).toContain('Step 3');
      await expect.poll(() => page.locator('[data-testid="chat-message"][data-role="agent"]').getAttribute('data-status')).toBe('done');
      const asked = fake.reads.filter((r) => r.startsWith('/updates')).map((r) => new URLSearchParams(r.slice(8)).get('tasks'));
      expect(asked.slice(1)).toEqual(['4', '5']);
      // Ещё два: новое число и конец ответа.
      await expect.poll(() => plans() - first).toBe(2);
    });
  });
});

describe('план в чате: правка', () => {
  it('сохраняется только изменённое, одним запросом; потом сказано, когда агент увидит', async () => {
    const fake = new FakeTasks();
    const after = task({ version: 8, status: 'filling', waits: true, deliverable: 'Отчёт на две страницы', byPerson: ['deliverable'] });
    fake.answers = [
      () => {
        fake.page = { ...fake.page, tasks: [after] };
        return { status: 200, body: { task: after } };
      },
    ];
    await fake.run(async (page) => {
      await unfold(page);
      await page.getByTestId('task-edit').click();
      await page.getByTestId('task-form-deliverable').fill('Отчёт на две страницы');
      await row(page, '3').getByTestId('task-form-item-deliverable').fill('Вывод и совет');
      await page.getByTestId('task-form-save').click();
      await page.getByTestId('task-waits').waitFor();
      expect(fake.patches).toEqual([
        {
          version: 7,
          changes: [
            { op: 'set', path: '', deliverable: 'Отчёт на две страницы' },
            { op: 'set', path: '3', deliverable: 'Вывод и совет' },
          ],
        },
      ]);
      await page.getByTestId('task-by-person').waitFor();
      expect(await page.getByTestId('task').getAttribute('data-status')).toBe('filling');
      expect(await page.getByTestId('task-form').count()).toBe(0);
      expect(await page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe('task-edit');
      // Свернули: по-прежнему видно, что агент ждёт сообщения (Т07.48).
      await unfold(page);
      expect(await page.getByTestId('task-waits').innerText()).toContain('waiting for your message');
    });
  });

  it('пункты: добавить, подпункт, сдвинуть, убрать; пустой новый пункт не уходит', async () => {
    const fake = new FakeTasks();
    fake.answers = [() => ({ status: 200, body: { task: task({ version: 8 }) } })];
    await fake.run(async (page) => {
      await unfold(page);
      await page.getByTestId('task-edit').click();
      await row(page, '1').getByTestId('task-form-item-remove').click();
      await row(page, '3').getByTestId('task-form-item-up').click();
      await row(page, '3').getByTestId('task-form-item-add').click();
      await page.getByTestId('task-form-save').click();
      expect(await page.getByTestId('task-form-field-error').getAttribute('data-reason')).toBe('empty');
      expect(fake.patches).toEqual([]);
      await row(page, '').getByTestId('task-form-item-deliverable').fill('Черновик');
      await page.getByTestId('task-form-save').click();
      await expect.poll(() => fake.patches).toEqual([
        { version: 7, changes: [{ op: 'plan', path: '', items: [{ keep: '3', items: [{ deliverable: 'Черновик' }] }, { keep: '2' }] }] },
      ]);
    });
  });

  it('без правок «Сохранить» просто закрывает форму', async () => {
    const fake = new FakeTasks();
    await fake.run(async (page) => {
      await unfold(page);
      await page.getByTestId('task-edit').click();
      await page.getByTestId('task-form-save').click();
      await expect.poll(() => page.getByTestId('task-form').count()).toBe(0);
      expect(fake.patches).toEqual([]);
    });
  });

  it('план уже изменили (409): текст человека на месте, нынешний рядом, второе сохранение — по новой версии', async () => {
    const fake = new FakeTasks();
    const fresh = task({ version: 9, aim: 'Зачем агента', items: [item('1', 'Собрать цифры'), item('2', 'Написать вывод')] });
    fake.answers = [() => ({ status: 409, body: { error: 'task-changed', task: fresh } }), () => ({ status: 200, body: { task: fresh } })];
    await fake.run(async (page) => {
      await unfold(page);
      await page.getByTestId('task-edit').click();
      await page.getByTestId('task-form-aim').fill('Моё зачем');
      await row(page, '3').getByTestId('task-form-item-deliverable').fill('Вывод и совет');
      await page.getByTestId('task-form-save').click();
      await page.getByTestId('task-form-changed').waitFor();
      expect(await page.getByTestId('task-form-aim').inputValue()).toBe('Моё зачем');
      expect(await page.locator('[data-testid="task-form-now"][data-field="aim"]').innerText()).toContain('Зачем агента');
      const plan = page.locator('[data-testid="task-form-now"][data-field="plan"]');
      expect(await plan.getByTestId('task-item').count()).toBe(2);
      expect(fake.patches).toHaveLength(1);
      await page.locator('[data-testid="task-form-take-now"][data-field="plan"]').click();
      expect(await page.getByTestId('task-form-item').count()).toBe(2);
      await page.getByTestId('task-form-save').click();
      await expect.poll(() => fake.patches.at(-1)).toEqual({ version: 9, changes: [{ op: 'set', path: '', aim: 'Моё зачем' }] });
    });
  });

  it('версия выросла, а это место прежнее (409): правка повторена молча по новой версии', async () => {
    const fake = new FakeTasks();
    const fresh = task({ version: 9, current: '3' });
    fake.answers = [() => ({ status: 409, body: { error: 'task-changed', task: fresh } }), () => ({ status: 200, body: { task: fresh } })];
    await fake.run(async (page) => {
      await unfold(page);
      await page.getByTestId('task-edit').click();
      await page.getByTestId('task-form-aim').fill('Моё зачем');
      await page.getByTestId('task-form-save').click();
      await page.getByTestId('task-form').waitFor({ state: 'detached' });
      const changes = [{ op: 'set', path: '', aim: 'Моё зачем' }];
      expect(fake.patches).toEqual([{ version: 7, changes }, { version: 9, changes }]);
    });
  });

  it('агент закончил задачу, пока форма открыта: форма и текст на месте', async () => {
    const fake = new FakeTasks();
    fake.streaming = true;
    fake.page = { ...fake.page, tasksRevision: 1 };
    let typed = false;
    // Сервер держит «что нового», пока человек не напечатал своё.
    fake.updates = Array.from({ length: 200 }, () => () => {
      if (typed) return { tasksRevision: 2, status: 'done' };
      return { tasksRevision: 1 };
    });
    await fake.run(async (page) => {
      await unfold(page);
      await page.getByTestId('task-edit').click();
      await page.getByTestId('task-form-aim').fill('Моё зачем');
      fake.page = { ...fake.page, tasks: [], finished: [{ number: 3, deliverable: 'Отчёт на страницу', closed: false }] };
      typed = true;
      await page.getByTestId('task-finished').waitFor();
      expect(await page.getByTestId('task-form-aim').inputValue()).toBe('Моё зачем');
    });
  });

  it('отказы: причина у поля; прочее — под формой, текст на месте', async () => {
    const fake = new FakeTasks();
    fake.answers = [
      () => ({ status: 400, body: { error: 'bad-change', change: 0, reason: 'too-long', field: 'aim' } }),
      () => ({ status: 423, body: { error: 'personal-closed' } }),
      () => ({ status: 404, body: { error: 'not-found' } }),
    ];
    await fake.run(async (page) => {
      await unfold(page);
      await page.getByTestId('task-edit').click();
      await page.getByTestId('task-form-aim').fill('Моё зачем');
      await page.getByTestId('task-form-save').click();
      const at = page.getByTestId('task-form-field-error');
      expect([await at.getAttribute('data-field'), await at.getAttribute('data-reason')]).toEqual([':aim', 'too-long']);
      for (const code of ['personal-closed', 'not-found']) {
        await page.getByTestId('task-form-save').click();
        await expect.poll(() => page.getByTestId('task-form-error').getAttribute('data-error').catch(() => null)).toBe(code);
      }
      expect(await page.getByTestId('task-form-aim').inputValue()).toBe('Моё зачем');
    });
  });

  it('план сменился, сообщения ещё не было: «агент ждёт» видно и после перезагрузки; читающему чужой чат — нет', async () => {
    const fake = new FakeTasks();
    fake.page = { ...fake.page, tasks: [task({ status: 'awaiting-ok', waits: true })] };
    await fake.run(async (page) => {
      await page.getByTestId('task-waits').waitFor();
      expect(await page.getByTestId('task-plan').getAttribute('data-open')).toBe('false');
    });
    fake.page = { ...fake.page, canEdit: false };
    await fake.run(async (page) => {
      await page.getByTestId('task-plan').waitFor();
      expect(await page.getByTestId('task-waits').count()).toBe(0);
    });
  });

  it('сообщение отправлено — «агент ждёт» уходит сразу, не дожидаясь конца ответа', async () => {
    const fake = new FakeTasks();
    fake.page = { ...fake.page, tasks: [task({ waits: true })] };
    fake.onSend = () => (fake.page = { ...fake.page, tasks: [task({ waits: false })] });
    // Ответ идёт всё время теста.
    fake.updates = [() => new Promise<object>(() => undefined)];
    await fake.run(async (page) => {
      await page.getByTestId('task-waits').waitFor();
      await page.getByTestId('chat-input').fill('Дальше');
      await page.getByTestId('chat-send').click();
      await page.getByTestId('task-waits').waitFor({ state: 'detached' });
      expect(await page.getByTestId('chat-message').last().getAttribute('data-status')).toBe('streaming');
    });
  });

  it('модель без инструментов: план стоит, и это видно у свёрнутого; плана нет — на его месте сказано почему', async () => {
    const fake = new FakeTasks();
    fake.plan = 'no-tools';
    await fake.run(async (page) => {
      const note = page.getByTestId('task-plan-no-tools');
      await note.waitFor();
      expect(await page.getByTestId('task-plan').getAttribute('data-open')).toBe('false');
      expect(await note.innerText()).toContain('The plan is on hold');
      await unfold(page);
      expect(await page.getByTestId('task-edit').count()).toBe(1);
    });
    fake.page = { ...fake.page, tasks: [] };
    await fake.run(async (page) => {
      expect(await page.getByTestId('task-plan-no-tools').innerText()).toBe('The model of this chat does not keep a plan.');
      expect(await page.getByTestId('task-plan').count()).toBe(0);
    });
  });

  it('модель без инструментов, открытых задач нет, готовые есть: у плана сказано, что модель его не ведёт', async () => {
    const fake = new FakeTasks();
    fake.plan = 'no-tools';
    fake.page = { ...fake.page, tasks: [], finished: [{ number: 2, deliverable: 'Письмо', closed: false }] };
    await fake.run(async (page) => {
      const note = page.getByTestId('task-plan-no-tools');
      await note.waitFor();
      expect(await page.getByTestId('task-plan').getAttribute('data-open')).toBe('false');
      expect(await note.innerText()).toBe('The model of this chat does not keep a plan.');
    });
  });

  it('задача в один шаг: строки плана нет; рядом с ней задача с пунктами — видна только она', async () => {
    const fake = new FakeTasks();
    fake.page = { ...fake.page, tasks: [task({ items: [] })] };
    await fake.run(async (page) => {
      await expect.poll(() => fake.reads.length).toBeGreaterThan(0);
      await page.waitForTimeout(150);
      expect(await page.getByTestId('task-plan').count()).toBe(0);
    });
    fake.page = { ...fake.page, tasks: [task(), task({ number: 9, items: [] })] };
    await fake.run(async (page) => {
      await unfold(page);
      expect(await page.getByTestId('task').evaluateAll((l) => l.map((x) => x.getAttribute('data-number')))).toEqual([String(task().number)]);
      expect(await page.getByTestId('task-plan-current').innerText()).not.toContain('other tasks');
    });
  });

  it('телефон 390 px: план и форма без боковой прокрутки, поле сообщения видно', async () => {
    const fake = new FakeTasks();
    fake.page = { ...fake.page, tasks: [task({ aim: 'Оченьдлинноесловобезпробелов'.repeat(12) })] };
    await fake.run(
      async (page) => {
        const wide = (): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
        await unfold(page);
        expect(await wide()).toBe(false);
        await page.getByTestId('task-edit').click();
        expect(await wide()).toBe(false);
        const input = await page.getByTestId('chat-input').boundingBox();
        expect(input !== null && input.y + input.height <= 844).toBe(true);
        // Поле сообщения не закрывает план: «Сохранить» видно и нажимается.
        const save = await page.getByTestId('task-form-save').boundingBox();
        expect(save !== null && input !== null && save.y + save.height <= input.y).toBe(true);
        const first = await page.getByTestId('task-form-aim').boundingBox();
        expect(first !== null && save !== null && first.y + 40 <= save.y).toBe(true);
        await page.getByTestId('task-form-cancel').click();
        await unfold(page);
        expect(await page.getByTestId('chat-message').first().isVisible()).toBe(true);
      },
      { width: 390, height: 844 },
    );
  });
});

it('пункты плоским списком: сверху вниз, подпункты за своим пунктом', () => {
  expect(flat(task().items).map((i) => i.path)).toEqual(['1', '2', '2.1', '3']);
});
