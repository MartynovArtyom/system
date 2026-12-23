// Э82 «Роли» (карточка 5.3; Т11.25, Т11.26, Т16.28): список ролей, имя и права роли. Доступ роли к базе здесь виден строкой,
// меняется в Э83. Договор сервера — #249; метки data-testid — #270 7948810665.
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { accessFail, cleanName, errorKey, roleName, type AccessFail } from './access-model';
import { deleteRole, getCategories, getRoles, patchRole, postRole, type Category, type Role, type RoleRights } from './api';
import { useApp } from './app-context';
import type { Key } from './i18n';
import { Link, Page } from './layout';
import { signedOut } from './notifications-context';
import { fill } from './notification-text';
import { PEOPLE_PATH } from './people/screens';
import { navigate, replace } from './router';

export const ROLES_PATH = '/system/roles';
export const ROLE_PREFIX = `${ROLES_PATH}/`;
export const ACCESS_PATH = '/system/access';

const RIGHTS = ['createCategories', 'assignCategories', 'grantAccess', 'securityNotices'] as const satisfies readonly (keyof RoleRights)[];

/** Отказ сервера словами. Число людей у занятой роли и ссылка на «Люди» — рядом. */
export function AccessError({ fail, testId }: { fail: AccessFail | null; testId: string }): ReactNode {
  const { tr, lang } = useApp();
  if (!fail) return null;
  return (
    <p className="save-error" role="alert" data-testid={testId} data-error={fail.code}>
      {fill(lang, errorKey(fail.code), { count: String(fail.count ?? '') })}{' '}
      {fail.code === 'role-in-use' && <Link to={PEOPLE_PATH}>{tr('room_people')}</Link>}
    </p>
  );
}

export type AccessLoad = { state: 'loading' } | { state: 'error'; fail: AccessFail } | { state: 'ready'; roles: Role[]; categories: Category[] };

/** Роли и категории вместе: в Э82 нужны названия категорий, в Э83 — и то и другое. reload перечитывает, не убирая экран. */
export function useRolesAndCategories(): { load: AccessLoad; reload: () => void; retry: () => void; setRoles: (change: (roles: Role[]) => Role[]) => void } {
  const [load, setLoad] = useState<AccessLoad>({ state: 'loading' });
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    let alive = true;
    Promise.all([getRoles(), getCategories()])
      .then(([roles, categories]) => alive && setLoad({ state: 'ready', roles, categories }))
      .catch((err: unknown) => {
        if (alive && !signedOut(err)) setLoad({ state: 'error', fail: accessFail(err) });
      });
    return () => {
      alive = false;
    };
  }, [turn]);
  const reload = useCallback(() => setTurn((n) => n + 1), []);
  const retry = useCallback(() => {
    setLoad({ state: 'loading' });
    reload();
  }, [reload]);
  const setRoles = useCallback(
    (change: (roles: Role[]) => Role[]) => setLoad((was) => (was.state === 'ready' ? { ...was, roles: change(was.roles) } : was)),
    [],
  );
  return { load, reload, retry, setRoles };
}

/** Загрузка и сбой чтения с повтором. */
export function LoadNotice({ load, testId, onRetry }: { load: AccessLoad; testId: string; onRetry: () => void }): ReactNode {
  const { tr } = useApp();
  if (load.state === 'loading') return <p className="status">{tr('loading')}</p>;
  if (load.state !== 'error') return null;
  return (
    <div>
      <AccessError fail={load.fail} testId={testId} />
      <button type="button" onClick={onRetry}>
        {tr('retry')}
      </button>
    </div>
  );
}

export function RolesScreen({ id = null }: { id?: string | null }): ReactNode {
  const { tr, lang } = useApp();
  const { load, reload, retry, setRoles } = useRolesAndCategories();
  const role = load.state === 'ready' ? (load.roles.find((r) => r.id === id) ?? null) : null;

  return (
    <Page
      testId="system-roles"
      title={tr('room_roles')}
      back={{
        fallback: id === null ? '/system' : ROLES_PATH,
        crumbs: [{ label: 'systemTitle', to: '/system' }, { label: 'room_roles' }],
      }}
    >
      <LoadNotice load={load} testId="role-error" onRetry={retry} />
      {load.state === 'ready' && (
        <div className={`comp roles${id === null ? '' : ' one'}`}>
          <section className="roles-side">
            <NewRole
              onCreated={(r) => {
                setRoles((list) => [...list, r]);
                navigate(ROLE_PREFIX + r.id);
              }}
            />
            <ul className="list comp-chats" data-testid="roles-list">
              {load.roles.map((r) => (
                <li key={r.id} data-testid="role-row" data-id={r.id} data-builtin={r.builtin ?? ''} data-people={r.people}>
                  <Link to={ROLE_PREFIX + r.id}>{roleName(r, lang)}</Link>
                  <span className="hint">{fill(lang, 'rolePeople', { count: String(r.people) })}</span>
                </li>
              ))}
            </ul>
          </section>
          <div className="comp-main">
            {role ? (
              <RolePage
                key={role.id}
                role={role}
                categories={load.categories}
                onChange={(next) => setRoles((list) => list.map((r) => (r.id === next.id ? next : r)))}
                onDeleted={() => {
                  setRoles((list) => list.filter((r) => r.id !== role.id));
                  replace(ROLES_PATH);
                }}
                onGone={reload}
              />
            ) : id === null ? (
              <p className="empty comp-pick">{tr('rolePick')}</p>
            ) : (
              <AccessError fail={{ code: 'not-found', count: null }} testId="role-error" />
            )}
          </div>
        </div>
      )}
    </Page>
  );
}

function NewRole({ onCreated }: { onCreated: (role: Role) => void }): ReactNode {
  const { tr } = useApp();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<AccessFail | null>(null);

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
      const role = await postRole(clean);
      setName('');
      onCreated(role);
    } catch (err) {
      if (!signedOut(err)) setFail(accessFail(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="access-form" onSubmit={(e) => void submit(e)}>
      <label className="field">
        {tr('roleNew')}
        <input data-testid="role-new-name" value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <button type="submit" className="primary" data-testid="role-create" disabled={busy}>
        {busy ? tr('saving') : tr('accessCreate')}
      </button>
      <AccessError fail={fail} testId="role-create-error" />
    </form>
  );
}

function RolePage(props: {
  role: Role;
  categories: Category[];
  onChange: (role: Role) => void;
  onDeleted: () => void;
  /** Роли на сервере уже нет: перечитать список. */
  onGone: () => void;
}): ReactNode {
  const { role, categories, onChange } = props;
  const { tr, lang } = useApp();
  const [name, setName] = useState(role.name);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [fail, setFail] = useState<AccessFail | null>(null);
  const [confirming, setConfirming] = useState(false);
  const master = role.builtin === 'master';

  async function run(work: () => Promise<void>): Promise<boolean> {
    setBusy(true);
    setSaved(false);
    setFail(null);
    try {
      await work();
      return true;
    } catch (err) {
      if (signedOut(err)) return false;
      const why = accessFail(err);
      setFail(why);
      if (why.code === 'not-found') props.onGone();
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function setRight(right: keyof RoleRights, on: boolean): Promise<void> {
    onChange({ ...role, rights: { ...role.rights, [right]: on } });
    const ok = await run(async () => onChange(await patchRole(role.id, { rights: { [right]: on } })));
    if (ok) setSaved(true);
    else onChange(role);
  }

  async function rename(e: FormEvent): Promise<void> {
    e.preventDefault();
    const clean = cleanName(name);
    if (clean === null) {
      setSaved(false);
      setFail({ code: 'bad-name', count: null });
      return;
    }
    // Имя прежнее — на сервер не идём.
    if (clean === role.name) {
      setFail(null);
      setSaved(true);
      return;
    }
    const ok = await run(async () => {
      const next = await patchRole(role.id, { name: clean });
      onChange(next);
      setName(next.name);
    });
    setSaved(ok);
  }

  async function remove(): Promise<void> {
    const ok = await run(() => deleteRole(role.id));
    if (ok) props.onDeleted();
    else setConfirming(false);
  }

  const names = role.categoryIds.map((c) => categories.find((x) => x.id === c)?.name).filter((n) => n !== undefined);
  const kinds = role.upload.map((k) => tr(`accessUpload_${k}`));

  return (
    <section className="role-page" data-testid="role-page" data-id={role.id}>
      <h2>{roleName(role, lang)}</h2>
      {role.builtin === null ? (
        <form className="access-form" onSubmit={(e) => void rename(e)}>
          <label className="field">
            {tr('roleName')}
            <input data-testid="role-name" value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <button type="submit" data-testid="role-rename" disabled={busy}>
            {tr('save')}
          </button>
        </form>
      ) : (
        <p className="hint">{tr(master ? 'roleMasterHint' : 'roleUserHint')}</p>
      )}
      <fieldset className="access-checks">
        <legend>{tr('roleRights')}</legend>
        {RIGHTS.filter((r) => role.rights[r] !== undefined).map((r) => (
          <label key={r} className="check">
            <input
              type="checkbox"
              data-testid={`role-right-${r}`}
              checked={role.rights[r] === true}
              disabled={master || busy}
              onChange={(e) => void setRight(r, e.target.checked)}
            />
            <span>
              {tr(`roleRight_${r}`)}
              <span className="hint">{tr(`roleRightHint_${r}` as Key)}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <AccessError fail={fail} testId="role-error" />
      {saved && (
        <p role="status" data-testid="role-saved">
          {tr('saved')}
        </p>
      )}
      <h2>{tr('room_baseAccess')}</h2>
      <p data-testid="role-access-summary">
        {master
          ? tr('roleAccessMaster')
          : `${names.length > 0 ? fill(lang, 'roleSees', { list: names.join(', ') }) : tr('roleSeesNothing')} ${
              kinds.length > 0 ? fill(lang, 'roleUploads', { list: kinds.join(', ') }) : tr('roleUploadsNothing')
            }`}
      </p>
      <Link to={`${ACCESS_PATH}?role=${role.id}`} testId="role-open-access">
        {tr('roleOpenAccess')}
      </Link>
      {role.builtin === null && (
        <div className="actions role-delete">
          {confirming ? (
            <>
              <span>{fill(lang, 'roleDeleteAsk', { name: role.name })}</span>
              <button type="button" className="danger" data-testid="role-delete-confirm" disabled={busy} onClick={() => void remove()}>
                {tr('accessDelete')}
              </button>
              <button type="button" data-testid="role-delete-cancel" disabled={busy} onClick={() => setConfirming(false)}>
                {tr('accessCancel')}
              </button>
            </>
          ) : (
            <button type="button" className="danger" data-testid="role-delete" disabled={busy} onClick={() => setConfirming(true)}>
              {tr('roleDelete')}
            </button>
          )}
        </div>
      )}
    </section>
  );
}
