// Экраны карточки 1.4: Э81 Люди, Э84 Сторонние сервисы (блок «Почтовый сервис»), Э02 Принятие приглашения.
// data-testid — по списку тестировщика в карточке 1.4 (#39) и PR #50 (поле сертификата).
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useApp } from '../app-context';
import { AFTER_SIGN_IN, Card, LOGIN_PATH } from '../auth/screens';
import { accessFail, roleName, type AccessFail } from '../access-model';
import { getRoles, putPersonRole, type Role } from '../api';
import { AccessError } from '../roles';
import { signedOut } from '../notifications-context';
import { t, type Key, type Lang } from '../i18n';
import { Page } from '../layout';
import { navigate } from '../router';
import { acceptInvite, checkInvite, getMail, getPeople, invitePerson, saveMail, type MailSettings, type PeopleList } from './api';

export const PEOPLE_PATH = '/system/people';
export const INVITE_PREFIX = '/invite/';

const SYSTEM_CRUMB = { label: 'systemTitle' as Key, to: '/system' };

/** Э81 Люди: список людей и ждущих приглашений; «Пригласить» — только у Мастера (Т03.09). */
export function PeopleScreen(): ReactNode {
  const { tr, me, lang } = useApp();
  const canInvite = me.user.role === 'master';
  const [list, setList] = useState<PeopleList | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(() => {
    void getPeople().then((r) => {
      if (r.ok) setList(r.data);
      else setFailed(true);
    });
  }, []);
  useEffect(load, [load]);
  // Роли для выбора (карточка 5.3; Т11.25): без них остаётся имя роли без выбора.
  const [roles, setRoles] = useState<Role[]>([]);
  const [rolesFail, setRolesFail] = useState<AccessFail | null>(null);
  useEffect(() => {
    let alive = true;
    getRoles()
      .then((list) => alive && setRoles(list.filter((r) => r.builtin !== 'master')))
      .catch((err: unknown) => alive && !signedOut(err) && setRolesFail(accessFail(err)));
    return () => {
      alive = false;
    };
  }, []);

  return (
    <Page testId="system-people" title={tr('peopleTitle')} back={{ fallback: '/system', crumbs: [SYSTEM_CRUMB, { label: 'peopleTitle' }] }}>
      {canInvite && <InviteForm lang={lang} onInvited={load} />}
      <section className="block">
        <h2>{tr('peopleList')}</h2>
        {failed && (
          <p className="save-error" role="alert">
            {tr('loadError')}
          </p>
        )}
        <AccessError fail={rolesFail} testId="people-roles-error" />
        {list && (
          <ul className="list" data-testid="people-list">
            {list.people.map((p) => (
              <li key={p.id} className="people-person" data-testid="people-person">
                <span className="access-name">{p.email}</span>
                {p.isMaster ? (
                  <span className="hint" data-testid="people-role" data-role={p.role?.id}>
                    {tr('peopleMaster')}
                  </span>
                ) : (
                  <PersonRole person={p} roles={roles} />
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
      {list && list.invitations.length > 0 && (
        <section className="block">
          <h2>{tr('peoplePending')}</h2>
          <ul className="list" data-testid="people-pending">
            {list.invitations.map((i) => (
              <li key={i.id}>
                {i.email}{' '}
                <span className="hint">
                  · {tr('peoplePendingUntil')} {new Date(i.expiresAt).toLocaleDateString(lang === 'uk' ? 'uk-UA' : 'en-GB')}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </Page>
  );
}

/** Роль человека: меняется на месте, действует со следующего его запроса. */
function PersonRole({ person, roles }: { person: PeopleList['people'][number]; roles: Role[] }): ReactNode {
  const { tr, lang } = useApp();
  const [roleId, setRoleId] = useState(person.role?.id ?? '');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [fail, setFail] = useState<AccessFail | null>(null);

  async function change(next: string): Promise<void> {
    const was = roleId;
    setRoleId(next);
    setBusy(true);
    setSaved(false);
    setFail(null);
    try {
      await putPersonRole(person.id, next);
      setSaved(true);
    } catch (err) {
      setRoleId(was);
      if (!signedOut(err)) setFail(accessFail(err));
    } finally {
      setBusy(false);
    }
  }

  if (roles.length === 0) return person.role ? <span className="hint">{roleName(person.role, lang)}</span> : null;
  return (
    <>
      <select
        data-testid="people-role"
        data-role={roleId}
        aria-label={`${tr('peopleRole')}: ${person.email}`}
        value={roleId}
        disabled={busy}
        onChange={(e) => void change(e.target.value)}
      >
        {!roles.some((r) => r.id === roleId) && (
          <option value={roleId} disabled>
            {tr('peopleRoleNone')}
          </option>
        )}
        {roles.map((r) => (
          <option key={r.id} value={r.id}>
            {roleName(r, lang)}
          </option>
        ))}
      </select>
      {saved && (
        <span role="status" data-testid="people-role-saved">
          {tr('saved')}
        </span>
      )}
      <AccessError fail={fail} testId="people-role-error" />
    </>
  );
}

type InviteOutcome = { kind: 'sent' } | { kind: 'link'; link: string } | { kind: 'error'; text: string } | null;

function InviteForm({ lang, onInvited }: { lang: Lang; onInvited: () => void }): ReactNode {
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<InviteOutcome>(null);
  const [copied, setCopied] = useState(false);

  async function submit(e: FormEvent): Promise<void> {
    e.preventDefault();
    setCopied(false);
    // Пустой адрес — подсказка сразу, без запроса (браузерная проверка required ничего не показывает при обходе).
    if (email.trim() === '') {
      setOutcome({ kind: 'error', text: t(lang, 'badEmail') });
      return;
    }
    setBusy(true);
    setOutcome(null);
    const r = await invitePerson(email, lang);
    setBusy(false);
    if (r.ok) {
      setOutcome(r.data.sent ? { kind: 'sent' } : { kind: 'link', link: r.data.link });
      setEmail('');
      onInvited();
      return;
    }
    const text =
      r.status === 429
        ? t(lang, 'tooMany')
        : r.status === 409
          ? t(lang, 'peopleInviteExists')
          : r.error === 'bad-email'
            ? t(lang, 'badEmail')
            : r.error.startsWith('mail-failed')
              ? `${t(lang, 'peopleInviteMailFailed')} ${r.error.slice('mail-failed: '.length)}`
              : t(lang, 'error');
    setOutcome({ kind: 'error', text });
  }

  return (
    <section className="block">
      <h2>{t(lang, 'peopleInviteTitle')}</h2>
      <form className="form-row" onSubmit={(e) => void submit(e)}>
        <label>
          {t(lang, 'peopleInviteEmail')}
          <input data-testid="people-invite-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <button type="submit" className="primary" data-testid="people-invite" disabled={busy}>
          {t(lang, 'peopleInvite')}
        </button>
      </form>
      {outcome?.kind === 'sent' && (
        <p role="status" data-testid="people-invite-sent">
          {t(lang, 'peopleInviteSent')}
        </p>
      )}
      {outcome?.kind === 'link' && (
        <div className="invite-link">
          <p className="hint">{t(lang, 'peopleInviteLinkHint')}</p>
          <label>
            {t(lang, 'peopleInviteLink')}
            <input data-testid="people-invite-link" readOnly value={outcome.link} onFocus={(e) => e.target.select()} />
          </label>
          <button
            type="button"
            data-testid="people-invite-copy"
            onClick={() => {
              void navigator.clipboard?.writeText(outcome.link).then(
                () => setCopied(true),
                () => setCopied(false),
              );
            }}
          >
            {copied ? t(lang, 'peopleInviteCopied') : t(lang, 'peopleInviteCopy')}
          </button>
        </div>
      )}
      {outcome?.kind === 'error' && (
        <p className="save-error" role="alert" data-testid="people-invite-error">
          {outcome.text}
        </p>
      )}
    </section>
  );
}

const MAIL_ERRORS: Partial<Record<string, Key>> = {
  'bad-host': 'mailHost',
  'bad-port': 'mailPort',
  'bad-user': 'mailUser',
  'bad-key': 'mailKey',
  'key-without-user': 'mailUser',
  'bad-from': 'mailFrom',
  'bad-ca': 'mailServerCert',
};

/** Блок «Почтовый сервис» на Э84 (страница — карточка 1.8, system-login.tsx): обычный SMTP (Т01.13). Ключ после сохранения на экран не возвращается (Т01.14). */
export function MailServiceBlock(): ReactNode {
  const { tr } = useApp();
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState<MailSettings | null | undefined>(undefined);
  const [form, setForm] = useState({ host: '', port: '587', user: '', key: '', from: '', ca: '' });
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<'saved' | { error: string } | null>(null);

  useEffect(() => {
    void getMail().then((r) => {
      if (!r.ok) {
        setSaved(null);
        return;
      }
      const s = r.data.settings;
      setSaved(s);
      if (s) setForm({ host: s.host, port: String(s.port), user: s.user, key: '', from: s.from, ca: s.ca });
    });
  }, []);

  const field = (name: keyof typeof form) => ({
    value: form[name],
    onChange: (e: { target: { value: string } }) => {
      setForm((f) => ({ ...f, [name]: e.target.value }));
      setStatus(null);
    },
  });

  async function submit(e: FormEvent): Promise<void> {
    e.preventDefault();
    setBusy(true);
    setStatus(null);
    const r = await saveMail(form);
    setBusy(false);
    if (r.ok) {
      setSaved(r.data.settings);
      setForm((f) => ({ ...f, key: '' }));
      setStatus('saved');
      return;
    }
    const fieldKey = MAIL_ERRORS[r.error];
    setStatus({
      error: r.error === 'key-required' ? tr('mailKeyRequired') : fieldKey ? `${tr('mailBad')} ${tr(fieldKey)}` : tr('error'),
    });
  }

  return (
    <section className="block service" data-testid="services-mail-block">
      <button type="button" className="service-head" data-testid="services-mail" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <strong>{tr('servicesMail')}</strong>
        <span className="hint">{saved ? tr('servicesMailConnected') : tr('servicesMailNotConnected')}</span>
      </button>
      {open && (
        <form className="auth-form service-form" onSubmit={(e) => void submit(e)}>
          <p className="hint">{tr('servicesMailHint')}</p>
          <label>
            {tr('mailHost')}
            <input data-testid="mail-host" autoComplete="off" {...field('host')} />
          </label>
          <label>
            {tr('mailPort')}
            <input data-testid="mail-port" inputMode="numeric" {...field('port')} />
          </label>
          <label>
            {tr('mailUser')}
            <input data-testid="mail-user" autoComplete="off" {...field('user')} />
          </label>
          <label>
            {tr('mailKey')}
            <input data-testid="mail-key" type="password" autoComplete="new-password" placeholder={saved?.hasKey ? tr('mailKeySaved') : ''} {...field('key')} />
          </label>
          <label>
            {tr('mailFrom')}
            <input data-testid="mail-from" type="email" {...field('from')} />
          </label>
          <label>
            {tr('mailServerCert')}
            <textarea data-testid="mail-server-cert" rows={4} spellCheck={false} {...field('ca')} />
            <span className="hint">{tr('mailServerCertHint')}</span>
          </label>
          <button type="submit" className="primary" data-testid="mail-save" disabled={busy}>
            {tr('mailSave')}
          </button>
          {status === 'saved' && (
            <p role="status" data-testid="mail-saved">
              {tr('mailSaved')}
            </p>
          )}
          {status !== null && status !== 'saved' && (
            <p className="auth-error" role="alert" data-testid="mail-error">
              {status.error}
            </p>
          )}
        </form>
      )}
    </section>
  );
}

/** Э02 Принятие приглашения: по действующей ссылке — пароль и вход; иначе «ссылка не действует» и путь ко входу. */
export function InviteScreen({ lang, token }: { lang: Lang; token: string }): ReactNode {
  const [state, setState] = useState<{ kind: 'loading' } | { kind: 'valid'; email: string } | { kind: 'invalid' } | { kind: 'error' }>({ kind: 'loading' });
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void checkInvite(token).then((r) => {
      if (!r.ok) setState(r.status === 429 ? { kind: 'error' } : { kind: 'invalid' });
      else setState(r.data.valid ? { kind: 'valid', email: r.data.email } : { kind: 'invalid' });
    });
  }, [token]);

  async function submit(e: FormEvent): Promise<void> {
    e.preventDefault();
    setBusy(true);
    setError('');
    const r = await acceptInvite(token, password);
    setBusy(false);
    if (r.ok) {
      // Полный переход: страницу после входа отдаёт сервер (как в 1.3).
      window.location.assign(AFTER_SIGN_IN);
      return;
    }
    if (r.error === 'invalid' || r.error === 'exists') {
      setState({ kind: 'invalid' });
      return;
    }
    setError(r.status === 429 ? t(lang, 'tooMany') : r.error === 'bad-password' ? t(lang, 'badPassword') : t(lang, 'error'));
  }

  if (state.kind === 'loading') return <p className="status">{t(lang, 'loading')}</p>;
  if (state.kind === 'error') {
    return (
      <Card title={t(lang, 'inviteTitle')}>
        <p className="auth-error" role="alert">
          {t(lang, 'tooMany')}
        </p>
      </Card>
    );
  }
  if (state.kind === 'invalid') {
    return (
      <Card title={t(lang, 'inviteTitle')}>
        <p data-testid="invite-expired">{t(lang, 'inviteExpired')}</p>
        <p className="auth-links">
          <a
            href={LOGIN_PATH}
            data-testid="invite-to-login"
            onClick={(e) => {
              e.preventDefault();
              navigate(LOGIN_PATH);
            }}
          >
            {t(lang, 'inviteToLogin')}
          </a>
        </p>
      </Card>
    );
  }
  return (
    <Card title={t(lang, 'inviteTitle')}>
      <p>
        {t(lang, 'inviteFor')} <strong data-testid="invite-email">{state.email}</strong>
      </p>
      <p className="hint">{t(lang, 'inviteSetPassword')}</p>
      <form className="auth-form" onSubmit={(e) => void submit(e)}>
        {/* Скрытое поле с адресом — чтобы менеджер паролей сохранил пару «почта — пароль». */}
        <input type="email" autoComplete="username" value={state.email} readOnly hidden />
        <label>
          {t(lang, 'password')}
          <input
            data-testid="invite-password"
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <span className="hint">{t(lang, 'passwordHint')}</span>
        </label>
        {error !== '' && (
          <p className="auth-error" role="alert">
            {error}
          </p>
        )}
        <button className="primary" type="submit" data-testid="invite-submit" disabled={busy}>
          {t(lang, 'inviteSubmit')}
        </button>
      </form>
    </Card>
  );
}
