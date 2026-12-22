// Э83 «Доступ к базе» (карточка 5.3; Т11.16–Т11.18, Т16.28, Т16.31, Т16.40–Т16.42, Т16.47): какая роль видит какие
// категории, что роль грузит и кому это видно; дерево категорий. Договор сервера — #249; метки data-testid — #270 7948810665.
// Строки — категории, столбцы — роли: дерево читается сверху вниз (решение тимлида 7948821147, п. 3).
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  accessFail,
  cleanName,
  inheritedFrom,
  parentOptions,
  roleName,
  rolesOpening,
  toggled,
  treeRows,
  visibilityFrom,
  type AccessFail,
  type TreeRow,
} from './access-model';
import {
  ApiError,
  deleteCategory,
  deleteCategoryPerson,
  getCategoryPeople,
  patchCategory,
  postCategory,
  putCategoryPerson,
  putRoleAccess,
  type Category,
  type CategoryPerson,
  type CategoryVisibility,
  type Role,
  type RoleAccess,
  type UploadKind,
} from './api';
import { useApp } from './app-context';
import { Page } from './layout';
import { signedOut } from './notifications-context';
import { fill } from './notification-text';
import { getPeople } from './people/api';
import { ACCESS_PATH, AccessError, LoadNotice, useRolesAndCategories } from './roles';
import { replace, useSearch } from './router';

export { ACCESS_PATH };
export const CATEGORIES_PATH = `${ACCESS_PATH}/categories`;

type AccessTab = 'roles' | 'categories';
const UPLOAD_KINDS: readonly UploadKind[] = ['file', 'record'];

function AccessTabs({ tab }: { tab: AccessTab }): ReactNode {
  const { tr } = useApp();
  const tabs = [
    { id: 'roles', to: ACCESS_PATH, label: 'accessTabRoles' },
    { id: 'categories', to: CATEGORIES_PATH, label: 'accessTabCategories' },
  ] as const;
  return (
    <nav className="tabs" role="tablist" aria-label={tr('room_baseAccess')}>
      {tabs.map((x) => (
        <a
          key={x.id}
          href={x.to}
          role="tab"
          aria-selected={tab === x.id}
          aria-current={tab === x.id ? 'page' : undefined}
          data-testid={`access-tab-${x.id}`}
          onClick={(e) => {
            if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
            e.preventDefault();
            if (tab !== x.id) replace(x.to);
          }}
        >
          {tr(x.label)}
        </a>
      ))}
    </nav>
  );
}

export function AccessScreen({ tab = 'roles' }: { tab?: AccessTab }): ReactNode {
  const { tr } = useApp();
  const { load, reload, retry, setRoles } = useRolesAndCategories();
  return (
    <Page
      testId="system-access"
      title={tr('room_baseAccess')}
      back={{ fallback: '/system', crumbs: [{ label: 'systemTitle', to: '/system' }, { label: 'room_baseAccess' }] }}
    >
      <AccessTabs tab={tab} />
      <LoadNotice load={load} testId="access-error" onRetry={retry} />
      {load.state === 'ready' &&
        (tab === 'roles' ? (
          <RolesTab roles={load.roles} categories={load.categories} setRoles={setRoles} onStale={reload} />
        ) : (
          <CategoriesTab roles={load.roles} categories={load.categories} onChanged={reload} />
        ))}
    </Page>
  );
}

/** Отступ строки дерева: глубже шестого уровня не растёт, иначе на телефоне не остаётся места названию. */
const indent = (depth: number): { paddingInlineStart: number } => ({ paddingInlineStart: Math.min(depth, 6) * 16 });

// ---- Вкладка «Роли и категории» ----

function RolesTab(props: {
  roles: Role[];
  categories: Category[];
  setRoles: (change: (roles: Role[]) => Role[]) => void;
  /** Роли или категории на сервере уже другие: перечитать. */
  onStale: () => void;
}): ReactNode {
  const { categories, setRoles } = props;
  const { tr, lang, me } = useApp();
  // Мастеру открыто всё, столбца у него нет.
  const roles = props.roles.filter((r) => r.builtin !== 'master');
  const fromUrl = new URLSearchParams(useSearch()).get('role');
  const marked = roles.some((r) => r.id === fromUrl) ? fromUrl : null;
  const [picked, setPicked] = useState<string | null>(marked);
  const current = roles.find((r) => r.id === picked)?.id ?? roles[0]?.id ?? null;
  const [busy, setBusy] = useState<string[]>([]);
  const [fail, setFail] = useState<AccessFail | null>(null);
  const rows = treeRows(categories);

  async function save(role: Role, access: RoleAccess): Promise<void> {
    const put = (next: Role): void => setRoles((list) => list.map((r) => (r.id === next.id ? next : r)));
    setFail(null);
    setBusy((list) => toggled(list, role.id, true));
    put({ ...role, ...access });
    try {
      put(await putRoleAccess(role.id, access));
    } catch (err) {
      put(role);
      if (signedOut(err)) return;
      const why = accessFail(err);
      setFail(why);
      if (why.code === 'not-found' || why.code === 'bad-category') props.onStale();
    } finally {
      setBusy((list) => toggled(list, role.id, false));
    }
  }

  const own = (role: Role): boolean => me.roleId === role.id;
  const locked = (role: Role): boolean => own(role) || busy.includes(role.id);
  const columnClass = (role: Role): string => `${role.id === current ? 'current' : ''}${role.id === marked ? ' marked' : ''}`;

  return (
    <>
      <p className="hint">{tr('accessRolesHint')}</p>
      <label className="field access-role-pick">
        {tr('accessRole')}
        <select data-testid="access-role-select" value={current ?? ''} onChange={(e) => setPicked(e.target.value)}>
          {roles.map((r) => (
            <option key={r.id} value={r.id}>
              {roleName(r, lang)}
            </option>
          ))}
        </select>
      </label>
      <AccessError fail={fail} testId="access-error" />
      {roles.some(own) && <p className="hint">{tr('accessOwnRole')}</p>}
      {rows.length === 0 ? (
        <p className="empty" data-testid="access-empty">
          {tr('accessEmpty')}
        </p>
      ) : (
        <div className="table-wrap">
          <table className="access-matrix" data-testid="access-matrix">
            <thead>
              <tr>
                <th scope="col">{tr('accessCategory')}</th>
                {roles.map((r) => (
                  <th key={r.id} scope="col" className={columnClass(r)} data-testid="access-role" data-role={r.id}>
                    {roleName(r, lang)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map(({ category: c, depth }) => (
                <tr key={c.id}>
                  <th scope="row">
                    <span className="access-name" style={indent(depth)}>
                      {c.name}
                    </span>
                  </th>
                  {roles.map((r) => {
                    const via = inheritedFrom(categories, r, c.id);
                    return (
                      <td key={r.id} className={columnClass(r)}>
                        <label className="check">
                          <input
                            type="checkbox"
                            data-testid="access-cell"
                            data-role={r.id}
                            data-category={c.id}
                            data-inherited={via !== null}
                            aria-label={`${roleName(r, lang)}: ${c.name}`}
                            checked={via !== null || r.categoryIds.includes(c.id)}
                            disabled={via !== null || locked(r)}
                            onChange={(e) => void save(r, { categoryIds: toggled(r.categoryIds, c.id, e.target.checked) })}
                          />
                          {via && <span className="hint">{fill(lang, 'accessVia', { name: via.name })}</span>}
                        </label>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <h2>{tr('accessUploadTitle')}</h2>
      <p className="hint">{tr('accessUploadHint')}</p>
      <div className="access-uploads">
        {roles.map((r) => (
          <RoleUpload
            key={r.id}
            role={r}
            roles={roles}
            categories={categories}
            rows={rows}
            className={columnClass(r)}
            locked={locked(r)}
            onSave={(access) => void save(r, access)}
          />
        ))}
      </div>
    </>
  );
}

function RoleUpload(props: {
  role: Role;
  roles: Role[];
  categories: Category[];
  rows: TreeRow[];
  className: string;
  locked: boolean;
  onSave: (access: RoleAccess) => void;
}): ReactNode {
  const { role, categories, locked, onSave } = props;
  const { tr, lang } = useApp();
  const seen = rolesOpening(categories, props.roles, role.uploadCategoryIds);
  const visibility = visibilityFrom(categories, role.uploadCategoryIds);
  const personal = visibility === 'personal';
  const uploads = role.upload.length > 0;
  return (
    <section className={`llm-row access-upload ${props.className}`} data-testid="access-upload" data-role={role.id}>
      <h3>{roleName(role, lang)}</h3>
      <div className="access-kinds">
        {UPLOAD_KINDS.map((k) => (
          <label key={k} className="check">
            <input
              type="checkbox"
              data-testid={`access-upload-${k}`}
              checked={role.upload.includes(k)}
              disabled={locked}
              onChange={(e) => onSave({ upload: toggled(role.upload, k, e.target.checked) })}
            />
            <span>{tr(`accessUpload_${k}`)}</span>
          </label>
        ))}
      </div>
      {uploads && props.rows.length > 0 && (
        <fieldset className="access-checks">
          <legend>{tr('accessUploadCategories')}</legend>
          {props.rows.map(({ category: c, depth }) => (
            <label key={c.id} className="check" style={indent(depth)}>
              <input
                type="checkbox"
                data-testid="access-upload-category"
                data-category={c.id}
                checked={role.uploadCategoryIds.includes(c.id)}
                disabled={locked}
                onChange={(e) => onSave({ uploadCategoryIds: toggled(role.uploadCategoryIds, c.id, e.target.checked) })}
              />
              <span className="access-name">{c.name}</span>
            </label>
          ))}
        </fieldset>
      )}
      {uploads && (
        <p data-testid="access-upload-seen" data-roles={personal ? '' : seen.map((r) => r.id).join(',')}>
          {personal
            ? tr('accessSeenPersonal')
            : seen.length === 0
              ? tr('accessSeenNobody')
              : fill(lang, 'accessSeen', { list: seen.map((r) => roleName(r, lang)).join(', ') })}
          {visibility === 'public' && ` ${tr('accessSeenPublic')}`}
        </p>
      )}
    </section>
  );
}

// ---- Вкладка «Категории» ----

const visibilityOf = (value: string): CategoryVisibility | null => (value === '' ? null : (value as CategoryVisibility));

/** Выбор видимости. «Личное» есть только у своей категории (Т16.42). */
function VisibilitySelect(props: {
  testId: string;
  value: CategoryVisibility | null;
  own: boolean;
  disabled: boolean;
  onChange: (v: CategoryVisibility | null) => void;
}): ReactNode {
  const { tr } = useApp();
  // Чужая личная категория: Мастер её видит, но снять «личное» не может — выбор показан и заперт.
  const foreign = !props.own && props.value === 'personal';
  return (
    <label className="field">
      {tr('categoryVisibility')}
      <select
        data-testid={props.testId}
        value={props.value ?? ''}
        disabled={props.disabled || foreign}
        onChange={(e) => props.onChange(visibilityOf(e.target.value))}
      >
        <option value="">{tr('categoryVisibility_none')}</option>
        <option value="public">{tr('categoryVisibility_public')}</option>
        <option value="hidden">{tr('categoryVisibility_hidden')}</option>
        {(props.own || foreign) && <option value="personal">{tr('categoryVisibility_personal')}</option>}
      </select>
    </label>
  );
}

function CategoriesTab({ roles, categories, onChanged }: { roles: Role[]; categories: Category[]; onChanged: () => void }): ReactNode {
  const { tr } = useApp();
  const [inside, setInside] = useState<Category | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const rows = treeRows(categories);
  // Категорию, внутри которой собирались создать, за это время могли удалить.
  const parent = inside && categories.some((c) => c.id === inside.id) ? inside : null;
  return (
    <>
      <NewCategory key={parent?.id ?? ''} parent={parent} onCancel={() => setInside(null)} onCreated={onChanged} />
      {rows.length === 0 ? (
        <p className="empty" data-testid="access-empty">
          {tr('categoriesEmpty')}
        </p>
      ) : (
        <ul className="list categories" data-testid="categories-tree">
          {rows.map(({ category, depth }) => (
            <CategoryRow
              key={category.id}
              category={category}
              depth={depth}
              roles={roles}
              categories={categories}
              open={editing === category.id}
              onOpen={(on) => setEditing(on ? category.id : null)}
              inside={parent?.id === category.id}
              onInside={(on) => setInside(on ? category : null)}
              onChanged={onChanged}
            />
          ))}
        </ul>
      )}
    </>
  );
}

function NewCategory({ parent, onCancel, onCreated }: { parent: Category | null; onCancel: () => void; onCreated: () => void }): ReactNode {
  const { tr, lang } = useApp();
  const [name, setName] = useState('');
  const [visibility, setVisibility] = useState<CategoryVisibility | null>(null);
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<AccessFail | null>(null);
  const field = useRef<HTMLInputElement>(null);
  // Форма одна на всё дерево и стоит над ним: после «Создать внутри» к ней надо подвести.
  useEffect(() => {
    if (parent) field.current?.focus();
  }, [parent]);

  async function submit(e: FormEvent): Promise<void> {
    e.preventDefault();
    const clean = cleanName(name);
    if (clean === null) {
      setFail({ code: 'bad-name', count: null });
      return;
    }
    setBusy(true);
    setFail(null);
    try {
      await postCategory({ name: clean, parentId: parent?.id ?? null, visibility });
      setName('');
      setVisibility(null);
      onCreated();
    } catch (err) {
      if (!signedOut(err)) setFail(accessFail(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="block access-form" onSubmit={(e) => void submit(e)}>
      <h2>{parent ? fill(lang, 'categoryNewInside', { name: parent.name }) : tr('categoryNew')}</h2>
      <label className="field">
        {tr('categoryName')}
        <input ref={field} data-testid="category-new-name" value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <VisibilitySelect testId="category-new-visibility" value={visibility} own disabled={busy} onChange={setVisibility} />
      <button type="submit" className="primary" data-testid="category-create" disabled={busy}>
        {busy ? tr('saving') : tr('accessCreate')}
      </button>
      {parent && (
        <button type="button" disabled={busy} onClick={onCancel}>
          {tr('accessCancel')}
        </button>
      )}
      <AccessError fail={fail} testId="category-error" />
    </form>
  );
}

/** Удаление: спросить; если в категории есть вещи — спросить ещё раз с их числом (things). */
type Deleting = { things: number | null } | null;

function CategoryRow(props: {
  category: Category;
  depth: number;
  roles: Role[];
  categories: Category[];
  open: boolean;
  onOpen: (on: boolean) => void;
  /** Форма сверху создаёт внутри этой категории. */
  inside: boolean;
  onInside: (on: boolean) => void;
  onChanged: () => void;
}): ReactNode {
  const { category: c, categories, onChanged } = props;
  const { tr, lang } = useApp();
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<AccessFail | null>(null);
  const [deleting, setDeleting] = useState<Deleting>(null);
  const seen = rolesOpening(categories, props.roles, [c.id]);

  async function remove(): Promise<void> {
    setBusy(true);
    setFail(null);
    try {
      await deleteCategory(c.id, deleting?.things ?? undefined);
      setDeleting(null);
      onChanged();
    } catch (err) {
      if (signedOut(err)) return;
      if (err instanceof ApiError && err.code === 'has-things' && err.count !== undefined) {
        setDeleting({ things: err.count });
        return;
      }
      setDeleting(null);
      const why = accessFail(err);
      setFail(why);
      if (why.code === 'not-found') onChanged();
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="llm-row category" style={{ marginInlineStart: indent(props.depth).paddingInlineStart }} data-testid="category" data-id={c.id} data-parent={c.parentId ?? ''} data-visibility={c.visibility ?? ''}>
      <div className="llm-head">
        <strong>{c.name}</strong>
        {c.visibility && <span className="tag">{tr(`categoryVisibility_${c.visibility}`)}</span>}
        <span className="hint">
          {seen.length > 0 ? fill(lang, 'categorySeen', { list: seen.map((r) => roleName(r, lang)).join(', ') }) : tr('categorySeenNobody')}
        </span>
      </div>
      <div className="actions llm-actions">
        {c.canCreateSub && (
          <button type="button" data-testid="category-add-sub" aria-expanded={props.inside} onClick={() => props.onInside(!props.inside)}>
            {tr('categoryAddSub')}
          </button>
        )}
        <button type="button" data-testid="category-edit" aria-expanded={props.open} onClick={() => props.onOpen(!props.open)}>
          {tr(props.open ? 'close' : 'categoryEdit')}
        </button>
        {c.canEdit && !deleting && (
          <button type="button" className="danger" data-testid="category-delete" onClick={() => setDeleting({ things: null })}>
            {tr('accessDelete')}
          </button>
        )}
      </div>
      {deleting && (
        <div className="notice" role="alert">
          <p>
            {deleting.things === null
              ? fill(lang, 'categoryDeleteAsk', { name: c.name })
              : fill(lang, 'categoryDeleteThings', { count: String(deleting.things) })}
          </p>
          <div className="actions llm-actions">
            <button
              type="button"
              className="danger"
              data-testid="category-delete-confirm"
              data-things={deleting.things ?? undefined}
              disabled={busy}
              onClick={() => void remove()}
            >
              {tr('accessDelete')}
            </button>
            <button type="button" data-testid="category-delete-cancel" disabled={busy} onClick={() => setDeleting(null)}>
              {tr('accessCancel')}
            </button>
          </div>
        </div>
      )}
      <AccessError fail={fail} testId="category-error" />
      {props.open && (
        <>
          <CategoryForm category={c} categories={categories} onChanged={onChanged} />
          {c.canEdit && <CategoryPeople category={c} />}
        </>
      )}
    </li>
  );
}

function CategoryForm({ category: c, categories, onChanged }: { category: Category; categories: Category[]; onChanged: () => void }): ReactNode {
  const { tr } = useApp();
  const [name, setName] = useState(c.name);
  const [visibility, setVisibility] = useState(c.visibility);
  const [parentId, setParentId] = useState(c.parentId);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [fail, setFail] = useState<AccessFail | null>(null);
  const changed = name.trim() !== c.name || visibility !== c.visibility || parentId !== c.parentId;

  async function submit(e: FormEvent): Promise<void> {
    e.preventDefault();
    setSaved(false);
    const clean = cleanName(name);
    if (clean === null) {
      setFail({ code: 'bad-name', count: null });
      return;
    }
    // Менять нечего — на сервер не идём: на экране уже то, что сохранено.
    if (!changed) {
      setFail(null);
      setSaved(true);
      return;
    }
    setBusy(true);
    setFail(null);
    try {
      // Уходит только изменённое: переносит категорию и тот, кому нельзя менять её имя.
      await patchCategory(c.id, {
        ...(clean === c.name ? {} : { name: clean }),
        ...(visibility === c.visibility ? {} : { visibility }),
        ...(parentId === c.parentId ? {} : { parentId }),
      });
      setName(clean);
      setSaved(true);
      onChanged();
    } catch (err) {
      if (signedOut(err)) return;
      const why = accessFail(err);
      setFail(why);
      if (why.code === 'not-found') onChanged();
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="access-form" onSubmit={(e) => void submit(e)}>
      <label className="field">
        {tr('categoryName')}
        <input data-testid="category-name" value={name} disabled={!c.canEdit} onChange={(e) => setName(e.target.value)} />
      </label>
      <VisibilitySelect testId="category-visibility" value={visibility} own={c.own} disabled={!c.canEdit} onChange={setVisibility} />
      <label className="field">
        {tr('categoryParent')}
        <select data-testid="category-parent" value={parentId ?? ''} onChange={(e) => setParentId(e.target.value === '' ? null : e.target.value)}>
          <option value="">{tr('categoryParentNone')}</option>
          {parentOptions(categories, c.id).map(({ category: p, depth }) => (
            <option key={p.id} value={p.id}>
              {'\u2003'.repeat(depth) + p.name}
            </option>
          ))}
        </select>
      </label>
      <button type="submit" className="primary" data-testid="category-save" disabled={busy}>
        {busy ? tr('saving') : tr('save')}
      </button>
      {saved && !changed && <span role="status">{tr('saved')}</span>}
      <p className="hint">{tr('categoryVisibilityHint')}</p>
      <AccessError fail={fail} testId="category-error" />
    </form>
  );
}

/**
 * Право людям на категорию и всё под ней (Т16.28). Список людей установки сервер отдаёт только Мастеру, поэтому добавить
 * нового человека может он; автор без этого списка видит и меняет тех, кому право уже дано.
 */
function CategoryPeople({ category }: { category: Category }): ReactNode {
  const { tr, me } = useApp();
  const [people, setPeople] = useState<CategoryPerson[] | null>(null);
  const [all, setAll] = useState<{ id: string; email: string }[]>([]);
  const [fail, setFail] = useState<AccessFail | null>(null);
  const master = me.user.role === 'master';

  useEffect(() => {
    let alive = true;
    getCategoryPeople(category.id)
      .then((list) => alive && setPeople(list))
      .catch((err: unknown) => alive && !signedOut(err) && setFail(accessFail(err)));
    if (master) {
      void getPeople().then((r) => {
        if (!alive) return;
        if (r.ok) setAll(r.data.people.filter((p) => !p.isMaster));
        else setFail({ code: 'failed', count: null });
      });
    }
    return () => {
      alive = false;
    };
  }, [category.id, master]);

  const left = people ? all.filter((p) => !people.some((x) => x.id === p.id)) : [];
  return (
    <section data-testid="category-people">
      <h3>{tr('categoryPeople')}</h3>
      <p className="hint">{tr('categoryPeopleHint')}</p>
      <AccessError fail={fail} testId="category-error" />
      {people?.length === 0 && <p className="empty">{tr('categoryPeopleEmpty')}</p>}
      <ul className="list">
        {people?.map((p) => (
          <CategoryPersonRow
            key={p.id}
            categoryId={category.id}
            person={p}
            onRemoved={() => setPeople((list) => list?.filter((x) => x.id !== p.id) ?? null)}
          />
        ))}
      </ul>
      {left.length > 0 && (
        <label className="field">
          {tr('categoryPersonAdd')}
          <select
            data-testid="category-person-add"
            value=""
            onChange={(e) => {
              const p = left.find((x) => x.id === e.target.value);
              // Строка появляется без прав: пока их не отметили и не сохранили, на сервере ничего нет.
              if (p) setPeople((list) => [...(list ?? []), { id: p.id, email: p.email, assign: false, createSub: false }]);
            }}
          >
            <option value="">{tr('categoryPersonPick')}</option>
            {left.map((p) => (
              <option key={p.id} value={p.id}>
                {p.email}
              </option>
            ))}
          </select>
        </label>
      )}
    </section>
  );
}

function CategoryPersonRow({ categoryId, person, onRemoved }: { categoryId: string; person: CategoryPerson; onRemoved: () => void }): ReactNode {
  const { tr } = useApp();
  const [kept, setKept] = useState({ assign: person.assign, createSub: person.createSub });
  const [draft, setDraft] = useState(kept);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [fail, setFail] = useState<AccessFail | null>(null);
  const onServer = kept.assign || kept.createSub;
  const changed = draft.assign !== kept.assign || draft.createSub !== kept.createSub;

  async function run(work: () => Promise<void>): Promise<boolean> {
    setBusy(true);
    setFail(null);
    setSaved(false);
    try {
      await work();
      return true;
    } catch (err) {
      if (!signedOut(err)) setFail(accessFail(err));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function save(): Promise<void> {
    // Оба права сняты — это «забрать», для него своя кнопка; сервер такой набор не принимает.
    if (!draft.assign && !draft.createSub) {
      setSaved(false);
      setFail({ code: 'bad-rights', count: null });
      return;
    }
    if (await run(() => putCategoryPerson(categoryId, person.id, draft))) {
      setKept(draft);
      setSaved(true);
    }
  }

  async function remove(): Promise<void> {
    if (!onServer || (await run(() => deleteCategoryPerson(categoryId, person.id)))) onRemoved();
  }

  const box = (right: 'assign' | 'createSub', testId: string, label: 'categoryPersonAssign' | 'categoryPersonCreate'): ReactNode => (
    <label className="check">
      <input
        type="checkbox"
        data-testid={testId}
        checked={draft[right]}
        disabled={busy}
        onChange={(e) => {
          setSaved(false);
          setDraft({ ...draft, [right]: e.target.checked });
        }}
      />
      <span>{tr(label)}</span>
    </label>
  );

  return (
    <li className="llm-share" data-testid="category-person" data-id={person.id}>
      <strong className="access-name">{person.email}</strong>
      <div className="access-kinds">
        {box('assign', 'category-person-assign', 'categoryPersonAssign')}
        {box('createSub', 'category-person-create', 'categoryPersonCreate')}
      </div>
      <div className="actions llm-actions">
        <button type="button" data-testid="category-person-save" disabled={busy || !changed} onClick={() => void save()}>
          {tr('save')}
        </button>
        <button type="button" data-testid="category-person-remove" disabled={busy} onClick={() => void remove()}>
          {tr('categoryPersonRemove')}
        </button>
        {saved && <span role="status">{tr('saved')}</span>}
      </div>
      <AccessError fail={fail} testId="category-error" />
    </li>
  );
}
