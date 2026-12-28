import { describe, expect, it } from 'vitest';
import type { CurrentUser } from './auth.js';
import { defaultOrder, memoryTileStore, normalizeOrder, saveTiles, tilesFor } from './tiles.js';

const master: CurrentUser = { id: 'm', role: 'master' };
const employee: CurrentUser = { id: 'e', role: 'employee' };

describe('плитки', () => {
  it('Т04.08: в свежей установке у нового человека «Мой кабинет» и «База знаний»; «Система» только по праву', () => {
    expect(defaultOrder(employee)).toEqual(['cabinet', 'knowledge']);
    expect(defaultOrder(master)).toEqual(['cabinet', 'knowledge', 'system']);
  });

  it('Т04.11: «Систему» у Мастера убрать нельзя, у роли без права её не добавить', () => {
    expect(normalizeOrder(master, ['cabinet', 'knowledge'])).toEqual(['cabinet', 'knowledge', 'system']);
    expect(normalizeOrder(employee, ['system', 'cabinet', 'knowledge'])).toEqual(['cabinet', 'knowledge']);
  });

  it('убирает неизвестное и повторы, сохраняет порядок', () => {
    expect(normalizeOrder(employee, ['desk', 'knowledge', 'desk', 'evil', 42, 'cabinet'])).toEqual([
      'desk',
      'knowledge',
      'cabinet',
    ]);
  });

  it('Т04.09: добавленная плитка сохраняется у этого человека и не видна другому', async () => {
    const store = memoryTileStore();
    await saveTiles(store, employee, ['cabinet', 'knowledge', 'comp']);
    expect((await tilesFor(store, employee)).map((x) => x.id)).toEqual(['cabinet', 'knowledge', 'comp']);
    expect((await tilesFor(store, { id: 'other', role: 'employee' })).map((x) => x.id)).toEqual(['cabinet', 'knowledge']);
  });

  it('плитки из коробки не убираются, закреплённые — убираются', async () => {
    const tiles = await tilesFor(memoryTileStore(), master);
    expect(tiles.every((x) => x.group === 'builtin' && !x.removable)).toBe(true);
    const saved = await saveTiles(memoryTileStore(), master, ['shelf']);
    expect(saved.find((x) => x.id === 'shelf')).toEqual({ id: 'shelf', group: 'pinned', removable: true });
  });

  it('Т11.16–Т11.18: плитка «Система» есть и у роли с правом задавать доступ; право сняли — плитки нет', async () => {
    const grant = { grantAccess: true, backupKeep: false };
    const store = memoryTileStore();
    expect((await tilesFor(store, employee, grant)).map((x) => x.id)).toEqual(['cabinet', 'knowledge', 'system']);
    // Из коробки: не убирается, как у Мастера; снятое право действует сразу, сохранённый порядок его не держит.
    expect((await saveTiles(store, employee, ['system', 'desk'], grant)).map((x) => x.id)).toEqual(['system', 'desk', 'cabinet', 'knowledge']);
    expect((await tilesFor(store, employee, { grantAccess: false, backupKeep: false })).map((x) => x.id)).toEqual(['desk', 'cabinet', 'knowledge']);
  });

  it('Т01.21: у роли, где из прав только срок хранения копий, плитка «Система» тоже есть: иначе до экрана не дойти', async () => {
    const [keep, none] = [{ grantAccess: false, backupKeep: true }, { grantAccess: false, backupKeep: false }];
    const store = memoryTileStore();
    expect((await saveTiles(store, employee, ['system', 'desk'], keep)).map((x) => x.id)).toEqual(['system', 'desk', 'cabinet', 'knowledge']);
    expect((await tilesFor(store, employee, none)).map((x) => x.id)).toEqual(['desk', 'cabinet', 'knowledge']);
  });
});
