import { describe, expect, it } from 'vitest';
import { rightsTouched } from './app.js';
import { ChatNews, NEWS_LIMITS, parseMark, shutPrint } from './chat-news.js';

const must = <T>(v: T | null): T => {
  if (v === null) throw new Error('пусто');
  return v;
};
const at = (n: ChatNews) => must(parseMark(n.mark(n.position(), shutPrint([]))));

describe('память об изменениях чата (5.35)', () => {
  it('после отметки видно новое, до неё — нет, и в тот же миг часов тоже; чужой чат не мешает', () => {
    const n = new ChatNews(() => 1_000);
    n.note('a', ['1']);
    const mark = at(n);
    expect(n.since('a', mark)).toEqual({ reload: false, ids: new Set() });
    n.note('b', ['x']);
    n.note('a', ['2', '3', '2']);
    expect(n.since('a', mark)).toEqual({ reload: false, ids: new Set(['2', '3']) });
    n.note('a', [null]);
    expect(n.since('a', mark)?.reload).toBe(true);
    expect(n.since('a', at(n))).toEqual({ reload: false, ids: new Set() });
  });

  it('забытое по числу и по времени и отметка до перезапуска — «не помню»; свежая отметка тихого чата годится', () => {
    let now = 1_000;
    const n = new ChatNews(() => now);
    const first = at(n);
    n.note('a', Array.from({ length: NEWS_LIMITS.events }, (_, i) => `${i}`));
    expect(n.since('a', first)?.ids.size).toBe(NEWS_LIMITS.events);
    n.note('a', ['ещё']);
    expect(n.since('a', first)).toBeNull();
    const second = at(n);
    n.note('a', ['после']);
    now += NEWS_LIMITS.keepMs + 1_000;
    n.note('b', ['x']);
    expect(n.since('a', second)).toBeNull();
    expect(n.since('a', at(n))).toEqual({ reload: false, ids: new Set() });
    n.note('a', ['новое']);
    expect(n.since('a', second)).toBeNull();
    expect(new ChatNews(() => now).since('a', at(n))).toBeNull();
  });

  it('будит только ждущих этого чата, пока они ждут', () => {
    const n = new ChatNews(() => 1);
    const woken: string[] = [];
    const [a, b] = [n.watch('a', () => woken.push('a')), n.watch('b', () => woken.push('b'))];
    n.note('a', ['1']);
    expect([woken, n.watchers('a'), n.watched()]).toEqual([['a'], 1, ['a', 'b']]);
    a();
    a();
    n.note('a', ['2']);
    n.wake(['b', 'нет']);
    expect([woken, n.watchers('a'), n.watched()]).toEqual([['a', 'b'], 0, ['b']]);
    b();
  });

  it('негодная отметка не читается', () => {
    for (const text of [null, '', '1', `${'a'.repeat(16)}.1`, `${'a'.repeat(16)}.1.короткий`, `${'a'.repeat(16)}.${'z'.repeat(12)}.${'A'.repeat(16)}`]) expect(parseMark(text)).toBeNull();
  });
});

describe('какой запрос мог изменить права (5.35)', () => {
  it('свой адрес вещи — её id; роли, категории, люди, файлы, запросы доступа и ответ на предложение агента — чьи угодно; чтение и прочее — ничьи', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    for (const path of [`/api/things/${id}`, `/api/things/${id}/access/x`, `/api/skills/${id}`, `/api/base/${id}`]) expect(rightsTouched(path, 'DELETE')).toEqual([id]);
    expect(rightsTouched(`/api/chats/${id}/archive`, 'PUT')).toEqual([id]);
    for (const path of ['/api/files/origin', '/api/categories/x/people', '/api/people', '/api/access-requests/x/grant', '/api/system/roles/x', '/api/chats/c/proposals/p']) expect(rightsTouched(path, 'POST')).toBeNull();
    for (const [path, method] of [[`/api/things/${id}`, 'GET'], ['/api/chats/c/messages', 'POST'], ['/api/filesx', 'POST'], ['/api/tiles', 'PUT']] as const) expect(rightsTouched(path, method)).toBeUndefined();
  });
});
