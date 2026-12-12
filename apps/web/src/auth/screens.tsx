// Экраны входа (карточка 1.3): Э01 Вход, Э03 Восстановление доступа Мастера кодом, Э04 Установщик.
// data-testid — ровно по списку тестировщика в карточке 1.3 (#31).
// В объёме карточки нет (строки других этапов): вход через Google и Microsoft, код из приложения,
// «Правила пользования», состояние «вход закрыт», язык встречи из настроек Системы.
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { navigate } from '../router';
import { checkRecoveryCode, createMaster, installStatus, setNewPassword, signIn, type ApiResult } from './api';
import { LANGS, t, type Lang } from './i18n';

/** Куда человек попадает после входа. Главный экран (Э10) делает карточка 1.5 и меняет этот адрес на свой. */
export const AFTER_SIGN_IN = '/';

export const LOGIN_PATH = '/login';
export const RECOVER_PATH = '/recover';
export const INSTALL_PATH = '/install';

/** Полный переход: страницу после входа отдаёт сервер. */
function signedIn(): void {
  window.location.assign(AFTER_SIGN_IN);
}

interface ScreenProps {
  lang: Lang;
}

function Card({ title, children }: { title: string; children: ReactNode }): ReactNode {
  return (
    <main className="auth">
      <section className="auth-card">
        <h1>{title}</h1>
        {children}
      </section>
    </main>
  );
}

function failureText(lang: Lang, result: ApiResult<unknown>): string {
  if (result.ok) return '';
  if (result.status === 429) return t(lang, 'tooMany');
  if (result.error === 'bad-email') return t(lang, 'badEmail');
  if (result.error === 'bad-password') return t(lang, 'badPassword');
  return t(lang, 'error');
}

/** Код показывается как есть: тест и человек берут его текст целиком. */
function CodeBox({ code, testId }: { code: string; testId: string }): ReactNode {
  return (
    <p className="auth-code" data-testid={testId}>
      {code}
    </p>
  );
}

function SavedCheckbox({ lang, checked, onChange, testId }: { lang: Lang; checked: boolean; onChange: (v: boolean) => void; testId: string }): ReactNode {
  return (
    <label className="auth-check">
      <input type="checkbox" data-testid={testId} checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {t(lang, 'codeSaved')}
    </label>
  );
}

export function LangSwitch({ lang, setLang }: { lang: Lang; setLang: (l: Lang) => void }): ReactNode {
  return (
    <div className="auth-lang" role="group" aria-label={t(lang, 'language')}>
      {LANGS.map((l) => (
        <button key={l} type="button" aria-pressed={l === lang} onClick={() => setLang(l)}>
          {l.toUpperCase()}
        </button>
      ))}
    </div>
  );
}

/** Э01 Вход: почта и пароль, ссылка на восстановление доступа Мастера, переключатель EN / UK. Регистрации нет. */
export function LoginScreen({ lang, setLang }: ScreenProps & { setLang: (l: Lang) => void }): ReactNode {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent): Promise<void> {
    e.preventDefault();
    setBusy(true);
    setError('');
    const result = await signIn(email, password);
    setBusy(false);
    if (result.ok) {
      signedIn();
      return;
    }
    setError(result.status === 429 ? t(lang, 'tooMany') : result.status === 401 || result.status === 400 || result.status === 403 ? t(lang, 'loginError') : t(lang, 'error'));
  }

  return (
    <>
      <LangSwitch lang={lang} setLang={setLang} />
      <Card title={t(lang, 'loginTitle')}>
        <form data-testid="login-form" className="auth-form" onSubmit={(e) => void submit(e)}>
          <label>
            {t(lang, 'email')}
            <input data-testid="login-email" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
          <label>
            {t(lang, 'password')}
            <input
              data-testid="login-password"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>
          {error !== '' && (
            <p className="auth-error" role="alert" data-testid="login-error">
              {error}
            </p>
          )}
          <button className="primary" type="submit" data-testid="login-submit" disabled={busy}>
            {t(lang, 'loginSubmit')}
          </button>
        </form>
        <p className="auth-links">
          <a
            href={RECOVER_PATH}
            data-testid="login-recover-link"
            onClick={(e) => {
              e.preventDefault();
              navigate(RECOVER_PATH);
            }}
          >
            {t(lang, 'loginRecover')}
          </a>
        </p>
      </Card>
    </>
  );
}

/** Э03: ввод запасного кода → новый код (один раз, «я сохранил код») и новый пароль → вошёл. */
export function RecoverScreen({ lang }: ScreenProps): ReactNode {
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [restored, setRestored] = useState<{ newCode: string; resetToken: string } | null>(null);
  const [saved, setSaved] = useState(false);
  const [password, setPassword] = useState('');

  async function check(e: FormEvent): Promise<void> {
    e.preventDefault();
    setBusy(true);
    setError('');
    const result = await checkRecoveryCode(code);
    setBusy(false);
    if (result.ok) {
      setRestored(result.data);
      setCode('');
      return;
    }
    setError(result.status === 400 ? t(lang, 'recoverError') : failureText(lang, result));
  }

  async function setNew(e: FormEvent): Promise<void> {
    e.preventDefault();
    if (restored === null) return;
    setBusy(true);
    setError('');
    const result = await setNewPassword(restored.resetToken, password);
    setBusy(false);
    if (result.ok) {
      signedIn();
      return;
    }
    setError(result.error === 'bad-token' ? t(lang, 'recoverExpired') : failureText(lang, result));
    if (result.error === 'bad-token') {
      setRestored(null);
      setSaved(false);
    }
  }

  const back = (
    <p className="auth-links">
      <a
        href={LOGIN_PATH}
        onClick={(e) => {
          e.preventDefault();
          navigate(LOGIN_PATH);
        }}
      >
        {t(lang, 'backToLogin')}
      </a>
    </p>
  );

  if (restored === null) {
    return (
      <Card title={t(lang, 'recoverTitle')}>
        <form className="auth-form" onSubmit={(e) => void check(e)}>
          <label>
            {t(lang, 'recoverCode')}
            <input data-testid="recover-code" autoComplete="off" spellCheck={false} required value={code} onChange={(e) => setCode(e.target.value)} />
          </label>
          {error !== '' && (
            <p className="auth-error" role="alert" data-testid="recover-error">
              {error}
            </p>
          )}
          <button className="primary" type="submit" data-testid="recover-check" disabled={busy}>
            {t(lang, 'recoverCheck')}
          </button>
        </form>
        {back}
      </Card>
    );
  }

  return (
    <Card title={t(lang, 'recoverTitle')}>
      <p>{t(lang, 'recoverRestored')}</p>
      <p className="hint">{t(lang, 'recoverNewCode')}</p>
      <CodeBox code={restored.newCode} testId="recover-new-code" />
      <SavedCheckbox lang={lang} checked={saved} onChange={setSaved} testId="recover-new-code-saved" />
      <form className="auth-form" onSubmit={(e) => void setNew(e)}>
        <label>
          {t(lang, 'recoverNewPassword')}
          <input
            data-testid="recover-new-password"
            type="password"
            autoComplete="new-password"
            required
            minLength={12}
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
        <button className="primary" type="submit" data-testid="recover-set-password" disabled={busy || !saved}>
          {t(lang, 'recoverSetPassword')}
        </button>
      </form>
    </Card>
  );
}

type InstallStep = { step: 'loading' } | { step: 'closed' } | { step: 'master' } | { step: 'code'; code: string } | { step: 'done' } | { step: 'error' };

/** Э04 Установщик: Мастер → запасной код → готово. Доступен, только пока в Системе нет ни одного Мастера. */
export function InstallScreen({ lang }: ScreenProps): ReactNode {
  const [state, setState] = useState<InstallStep>({ step: 'loading' });
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let alive = true;
    void installStatus().then((r) => {
      if (alive) setState(r.ok ? (r.data.open ? { step: 'master' } : { step: 'closed' }) : { step: 'error' });
    });
    return () => {
      alive = false;
    };
  }, []);

  async function create(e: FormEvent): Promise<void> {
    e.preventDefault();
    setBusy(true);
    setError('');
    const result = await createMaster(email, password);
    setBusy(false);
    if (result.ok) {
      setPassword('');
      setState({ step: 'code', code: result.data.recoveryCode });
      return;
    }
    if (result.error === 'installed') {
      setState({ step: 'closed' });
      return;
    }
    setError(failureText(lang, result));
  }

  switch (state.step) {
    case 'loading':
      return <Card title={t(lang, 'installTitle')}>{t(lang, 'loading')}</Card>;
    case 'error':
      return <Card title={t(lang, 'installTitle')}>{t(lang, 'error')}</Card>;
    case 'closed':
      return (
        <Card title={t(lang, 'installTitle')}>
          <p data-testid="installer-closed">{t(lang, 'installClosed')}</p>
        </Card>
      );
    case 'master':
      return (
        <Card title={t(lang, 'installTitle')}>
          <p className="hint">{t(lang, 'installStepMaster')}</p>
          <form className="auth-form" onSubmit={(e) => void create(e)}>
            <label>
              {t(lang, 'email')}
              <input data-testid="installer-email" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
            </label>
            <label>
              {t(lang, 'password')}
              <input
                data-testid="installer-password"
                type="password"
                autoComplete="new-password"
                required
                minLength={12}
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
            <button className="primary" type="submit" data-testid="installer-create" disabled={busy}>
              {t(lang, 'installCreate')}
            </button>
          </form>
        </Card>
      );
    case 'code':
      return (
        <Card title={t(lang, 'installTitle')}>
          <p className="hint">{t(lang, 'installStepCode')}</p>
          <p>{t(lang, 'codeShownOnce')}</p>
          <CodeBox code={state.code} testId="recovery-code" />
          <SavedCheckbox lang={lang} checked={saved} onChange={setSaved} testId="recovery-code-saved" />
          <button className="primary" type="button" data-testid="installer-next" disabled={!saved} onClick={() => setState({ step: 'done' })}>
            {t(lang, 'installNext')}
          </button>
        </Card>
      );
    case 'done':
      return (
        <Card title={t(lang, 'installTitle')}>
          <div data-testid="installer-done">
            <p className="hint">{t(lang, 'installStepDone')}</p>
            <p>{t(lang, 'installDone')}</p>
            <button className="primary" type="button" data-testid="installer-go-login" onClick={() => navigate(LOGIN_PATH)}>
              {t(lang, 'installGoLogin')}
            </button>
          </div>
        </Card>
      );
  }
}
