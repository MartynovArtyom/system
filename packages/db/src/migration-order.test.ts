// Страж порядка миграций (карточка 1.13). node-pg-migrate с checkOrder отказывается применять миграцию,
// номер которой меньше уже применённой, поэтому живая установка не обновится, если ветка слита с «ранним» номером.
// Свежая установка этого не видит, поэтому порядок проверяется по списку слияния packages/db/migration-order.txt.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEFAULT_MIGRATIONS_DIR, listMigrations } from './index.js';

const ORDER_FILE = fileURLToPath(new URL('../migration-order.txt', import.meta.url));

async function mergeOrder(): Promise<string[]> {
  const text = await readFile(ORDER_FILE, 'utf8');
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
}

const number = (name: string): bigint => {
  const m = /^(\d+)_/.exec(name);
  if (!m) throw new Error(`имя миграции без номера: ${name}`);
  return BigInt(m[1] as string);
};

describe('порядок миграций', () => {
  it('в списке слияния каждая следующая миграция с номером больше предыдущей', async () => {
    const order = await mergeOrder();
    expect(order.length).toBeGreaterThan(0);
    for (let i = 1; i < order.length; i++) {
      expect(number(order[i] as string) > number(order[i - 1] as string), `${order[i]} после ${order[i - 1]}`).toBe(true);
    }
  });

  it('список слияния совпадает с папкой миграций: новая миграция дописана в конец списка', async () => {
    // Папка в порядке номеров, как её применяет node-pg-migrate; совпадение с возрастающим списком слияния
    // значит, что новая миграция и последняя в списке, и с самым большим номером.
    expect(await listMigrations(DEFAULT_MIGRATIONS_DIR)).toEqual(await mergeOrder());
  });
});
