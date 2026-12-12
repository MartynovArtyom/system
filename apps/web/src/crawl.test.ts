// Обход всех видимых элементов управления на экранах карточки 1.5 (Э10, Э11, Э20, Э80, Э95 и то, куда они ведут):
// каждый клик должен что-то сделать — сменить адрес или содержимое страницы. «Готово, когда» карточки 1.5.
// Собирает интерфейс Vite во временную папку, поднимает настоящий сервер с заглушкой входа, ходит Chromium-ом.
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from '@playwright/test';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHandler } from '../../server/src/app';
import { stubWhoAmI } from '../../server/src/whoami-stub.test-support';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const START = ['/home', '/home/tiles', '/cabinet', '/cabinet/comp', '/cabinet/shelf', '/cabinet/settings', '/system'];
const CLICKABLE = 'a[href], button, [role="menuitem"]';

let outDir: string;
let server: Server;
let base: string;
let browser: Browser;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'web-crawl-'));
  await build({
    root: fileURLToPath(new URL('..', import.meta.url)),
    logLevel: 'error',
    build: { outDir, emptyOutDir: true },
  });
  server = createServer(createHandler(SHA, { webDir: outDir, whoAmI: stubWhoAmI }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch();
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((r) => server?.close(() => r()));
  rmSync(outDir, { recursive: true, force: true });
});

interface Control {
  key: string;
  label: string;
}

async function controls(page: Page): Promise<Control[]> {
  return page.$$eval(CLICKABLE, (els) =>
    els
      .filter((el) => {
        const r = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        // Уже выбранный вариант переключателя (aria-pressed=true) — состояние, а не действие.
        return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && el.getAttribute('aria-pressed') !== 'true';
      })
      .map((el, i) => ({
        key: el.getAttribute('data-testid') ?? `#${i}:${(el.textContent ?? '').trim()}`,
        label: (el.getAttribute('aria-label') ?? el.textContent ?? '').trim(),
      })),
  );
}

async function snapshot(page: Page): Promise<string> {
  return `${page.url()}\n${await page.locator('#root').innerHTML()}`;
}

/** Два набора плиток: свежий (по умолчанию) и со всеми закреплёнными — чтобы были видны ✕, коридор, «Усе вже додано». */
type Seed = 'fresh' | 'full';
const ALL_PINNED = ['cabinet', 'knowledge', 'system', 'desk', 'comp', 'shelf', 'projects', 'chats', 'processes'];
let userSeq = 0;

/** Каждый проход начинается с нового человека: состояние сервера не тянется от прошлого клика. */
async function open(page: Page, role: string, seed: Seed, url: string, path: string[]): Promise<void> {
  const value = `${role}:u${++userSeq}`;
  await page.context().addCookies([{ name: 'system-stub-user', value, url: base }]);
  if (seed === 'full') {
    const res = await page.request.put(`${base}/api/tiles`, {
      headers: { 'Content-Type': 'application/json', cookie: `system-stub-user=${value}` },
      data: { order: ALL_PINNED },
    });
    expect(res.ok()).toBe(true);
  }
  await page.goto(base + url);
  await page.waitForSelector('main');
  for (const key of path) await clickByKey(page, key);
}

async function clickByKey(page: Page, key: string): Promise<void> {
  if (key.startsWith('#')) {
    const idx = Number(key.slice(1, key.indexOf(':')));
    await page.locator(CLICKABLE).nth(idx).click();
  } else {
    await page.getByTestId(key).first().click();
  }
  await page.waitForTimeout(20);
}

async function crawl(role: string, seed: Seed): Promise<{ dead: string[]; clicked: number }> {
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const dead: string[] = [];
  let clicked = 0;
  const seen = new Set<string>();
  const queue: { url: string; path: string[] }[] = START.map((url) => ({ url, path: [] }));

  while (queue.length > 0) {
    const item = queue.shift()!;
    const stateKey = `${item.url}|${item.path.join('>')}`;
    if (seen.has(stateKey)) continue;
    seen.add(stateKey);
    await open(page, role, seed, item.url, item.path);
    const list = await controls(page);
    for (const c of list) {
      await open(page, role, seed, item.url, item.path);
      const before = await snapshot(page);
      await clickByKey(page, c.key);
      clicked++;
      const after = await snapshot(page);
      const newUrl = new URL(page.url()).pathname;
      if (after === before) dead.push(`${role}/${seed} ${stateKey}: «${c.label}» (${c.key})`);
      else if (newUrl !== item.url) queue.push({ url: newUrl, path: [] });
      else if (item.path.length < 2) queue.push({ url: item.url, path: [...item.path, c.key] });
    }
  }
  await context.close();
  expect(errors, 'ошибки в консоли страницы').toEqual([]);
  return { dead, clicked };
}

describe('обход элементов управления (карточка 1.5)', () => {
  it.each([
    ['master', 'fresh'],
    ['master', 'full'],
    ['employee', 'fresh'],
  ] as const)('%s, плитки %s: мёртвых элементов нет', async (role, seed) => {
    const { dead, clicked } = await crawl(role, seed);
    expect(clicked).toBeGreaterThan(20);
    expect(dead).toEqual([]);
  }, 600_000);
});
