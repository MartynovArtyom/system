import { describe, expect, it } from 'vitest';
import { entry, KEYS } from './i18n';
import { add, addable, move, remove, restoreAt, type Tile } from './tiles';

const tiles: Tile[] = [
  { id: 'cabinet', group: 'builtin', removable: false },
  { id: 'knowledge', group: 'builtin', removable: false },
  { id: 'desk', group: 'pinned', removable: true },
  { id: 'comp', group: 'pinned', removable: true },
];

describe('плитки в интерфейсе', () => {
  it('сдвиг идёт внутри своей группы', () => {
    expect(move(tiles, 'knowledge', -1)).toEqual(['knowledge', 'cabinet', 'desk', 'comp']);
    expect(move(tiles, 'knowledge', 1)).toEqual(['cabinet', 'knowledge', 'desk', 'comp']);
    expect(move(tiles, 'desk', -1)).toEqual(['cabinet', 'knowledge', 'desk', 'comp']);
    expect(move(tiles, 'comp', -1)).toEqual(['cabinet', 'knowledge', 'comp', 'desk']);
  });

  it('добавить, убрать, вернуть на место', () => {
    expect(add(tiles, 'shelf')).toEqual(['cabinet', 'knowledge', 'desk', 'comp', 'shelf']);
    expect(remove(tiles, 'cabinet')).toEqual(['cabinet', 'knowledge', 'desk', 'comp']);
    expect(remove(tiles, 'desk')).toEqual(['cabinet', 'knowledge', 'comp']);
    const without = tiles.filter((x) => x.id !== 'desk');
    expect(restoreAt(without, 'desk', 2)).toEqual(['cabinet', 'knowledge', 'desk', 'comp']);
    expect(addable(tiles)).toEqual(['shelf', 'projects', 'chats', 'processes']);
  });

  it('у каждой строки словаря есть EN и UK', () => {
    for (const k of KEYS) {
      const e = entry(k);
      expect(e.en.trim(), k).not.toBe('');
      expect(e.uk.trim(), k).not.toBe('');
    }
  });
});
