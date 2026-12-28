// Дерево категорий глазами человека (карточка 5.1): без базы, на построенном дереве.
import { describe, expect, it } from 'vitest';
import { buildTree, isLooser, strictest, type Access, type CategoryNode } from './access.js';

const me = 'me';
const access = (over: Partial<Access> = {}): Access => ({
  personId: me,
  master: false,
  roleId: 'hr',
  securityNotices: false,
  createCategories: false,
  assignCategories: false,
  createSkills: true,
  grantAccess: false,
  backupKeep: false,
  upload: [],
  ...over,
});
const node = (id: string, parentId: string | null = null, over: Partial<CategoryNode> = {}): CategoryNode => ({
  id,
  name: `имя ${id}`,
  parentId,
  authorId: null,
  visibility: null,
  ...over,
});
const seen = (t: ReturnType<typeof buildTree>) => [...t.nodes.keys()].filter((id) => t.visible(id));

describe('видимость из нескольких категорий', () => {
  it('действует самая закрытая; ни у одной нет — null', () => {
    expect(strictest(['public', 'hidden'])).toBe('hidden');
    expect(strictest(['hidden', 'personal', 'public'])).toBe('personal');
    expect(strictest([null, 'public', null])).toBe('public');
    expect(strictest([null])).toBeNull();
    expect(strictest([])).toBeNull();
  });
  it('менее закрытая', () => {
    expect([isLooser('personal', 'hidden'), isLooser('hidden', 'public'), isLooser('hidden', 'hidden'), isLooser('public', 'personal')]).toEqual([true, true, false, false]);
  });
});

describe('дерево категорий', () => {
  const nodes = [node('a'), node('a1', 'a'), node('a2', 'a1'), node('b'), node('b1', 'b')];

  it('роли открыт родитель — видны все подкатегории; открыта подкатегория — родитель и соседи не видны', () => {
    expect(seen(buildTree(access(), nodes, [{ roleId: 'hr', categoryId: 'a' }], []))).toEqual(['a', 'a1', 'a2']);
    expect(seen(buildTree(access(), nodes, [{ roleId: 'hr', categoryId: 'a1' }], []))).toEqual(['a1', 'a2']);
    expect(seen(buildTree(access(), nodes, [{ roleId: 'sales', categoryId: 'a' }], []))).toEqual([]);
    expect(seen(buildTree(access({ roleId: null }), nodes, [{ roleId: 'hr', categoryId: 'a' }], []))).toEqual([]);
  });

  it('чужая личная закрывает и всё под ней — роли, данному праву и праву задавать доступ; Мастер видит; автор видит свою', () => {
    const withPersonal = [node('a'), node('p', 'a', { authorId: 'other', visibility: 'personal' }), node('p1', 'p'), node('mine', null, { authorId: me, visibility: 'personal' })];
    const opened = [{ roleId: 'hr', categoryId: 'a' }];
    const grants = [{ categoryId: 'p1', canAssign: true, canCreateSub: true }];
    expect(seen(buildTree(access(), withPersonal, opened, grants))).toEqual(['a', 'mine']);
    expect(seen(buildTree(access({ grantAccess: true }), withPersonal, [], []))).toEqual(['a', 'mine']);
    expect(seen(buildTree(access({ master: true }), withPersonal, [], []))).toEqual(['a', 'p', 'p1', 'mine']);
  });

  it('присваивать: право роли — из видимых; своя категория — без права роли; данное право — на ветку вниз', () => {
    const own = [...nodes, node('mine', null, { authorId: me })];
    const byRole = buildTree(access({ assignCategories: true }), own, [{ roleId: 'hr', categoryId: 'a1' }], []);
    expect([...byRole.nodes.keys()].filter((id) => byRole.canAssign(id))).toEqual(['a1', 'a2', 'mine']);
    const byGrant = buildTree(access(), own, [], [{ categoryId: 'b', canAssign: true, canCreateSub: false }]);
    expect([...byGrant.nodes.keys()].filter((id) => byGrant.canAssign(id))).toEqual(['b', 'b1', 'mine']);
    expect(byGrant.canCreateSub('b')).toBe(false);
    const sub = buildTree(access(), own, [], [{ categoryId: 'b', canAssign: false, canCreateSub: true }]);
    expect([sub.canCreateSub('b1'), sub.canAssign('b1'), sub.canCreateSub('a')]).toEqual([true, false, false]);
  });

  it('видимость вещи — своя у категории или ближайшая сверху; роли — по всей цепочке; имя личной в журнал не идёт', () => {
    const t = buildTree(
      access(),
      [node('r', null, { visibility: 'hidden' }), node('r1', 'r'), node('r2', 'r1', { visibility: 'public' }), node('p', null, { visibility: 'personal' }), node('p1', 'p')],
      [{ roleId: 'hr', categoryId: 'r' }, { roleId: 'sales', categoryId: 'r2' }],
      [],
    );
    expect(['r', 'r1', 'r2', 'p1'].map((id) => t.effectiveVisibility(id))).toEqual(['hidden', 'hidden', 'public', 'personal']);
    expect([...t.rolesOpening(['r2'])].sort()).toEqual(['hr', 'sales']);
    expect([...t.rolesOpening(['r1'])]).toEqual(['hr']);
    expect([t.journalName('r1'), t.journalName('p'), t.journalName('p1')]).toEqual(['имя r1', 'p', 'p1']);
  });
});
