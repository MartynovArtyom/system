// Экраны входа (карточка 1.3): Э01 Вход, Э03 Восстановление доступа Мастера кодом, Э04 Установщик.
// data-testid — ровно по списку тестировщика в карточке 1.3 (#31).
// Карточка 1.8: шаг «код из приложения» после пароля (и после запасного кода, и после поставщика) и кнопки Google / Microsoft.
// В объёме нет (строки других этапов): «Правила пользования», состояние «вход закрыт», язык встречи из настроек Системы.
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { navigate } from '../router';
import {
  checkRecoveryCode,
  confirmInstallCode,
  createMaster,
  installStatus,
  loginCodeOf,
  loginCodeState,
  loginProviders,
  reissueInstallCode,
  setNewPassword,
  signIn,
  startProviderSignIn,
  verifyLoginCode,
  type ApiResult,
  type LoginCodeState,
  type Provider,
} from './api';
import { LANGS, t, type Lang } from '../i18n';

/** Куда человек попадает после входа: главный экран Э10 (карточка 1.5). */
export const AFTER_SIGN_IN = '/home';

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

export function Card({ title, children }: { title: string; children: ReactNode }): ReactNode {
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

/**
 * Шаг «код из приложения» (Т03.10): при первом входе после включения — ключ для приложения и подтверждение кодом,
 * дальше — только код. Сеанс создаёт сервер после верного кода.
 */
function CodeStep({ lang, state, onRestart }: { lang: Lang; state: LoginCodeState; onRestart: () => void }): ReactNode {
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [expired, setExpired] = useState(false);

  async function submit(e: FormEvent): Promise<void> {
    e.preventDefault();
    setBusy(true);
    setError('');
    const result = await verifyLoginCode(code.replace(/\s+/g, ''));
    setBusy(false);
    if (result.ok) {
      signedIn();
      return;
    }
    setCode('');
    if (result.status === 429) setError(t(lang, 'tooMany'));
    else if (result.error === 'BAD_CODE') setError(t(lang, 'codeWrong'));
    else if (result.status === 401) setExpired(true);
    else setError(t(lang, 'error'));
  }

  if (expired) {
    return (
      <>
        <p className="auth-error" role="alert" data-testid="login-totp-expired">
          {t(lang, 'codeExpired')}
        </p>
        <p className="auth-links">
          <button type="button" onClick={onRestart}>
            {t(lang, 'backToLogin')}
          </button>
        </p>
      </>
    );
  }

  return (
    <>
      {state.mode === 'enroll' && state.secret !== undefined && (
        <>
          <p>{t(lang, 'codeEnrollHint')}</p>
          <p className="hint">{t(lang, 'codeKey')}</p>
          <p className="auth-code" data-testid="totp-secret" data-secret={state.secret}>
            {state.secret.replace(/(.{4})/g, '$1 ').trim()}
          </p>
          {state.otpauth !== undefined && (
            <p className="auth-links">
              <a href={state.otpauth}>{t(lang, 'codeOpenApp')}</a>
            </p>
          )}
        </>
      )}
      {state.mode === 'code' && <p>{t(lang, 'codeHint')}</p>}
      <form className="auth-form" onSubmit={(e) => void submit(e)}>
        <label>
          {t(lang, 'codeLabel')}
          <input
            data-testid="login-totp-code"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9 ]{6,7}"
            maxLength={7}
            required
            autoFocus
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
        </label>
        {error !== '' && (
          <p className="auth-error" role="alert" data-testid="login-totp-error">
            {error}
          </p>
        )}
        <button className="primary" type="submit" data-testid="login-totp-submit" disabled={busy}>
          {t(lang, 'codeSubmit')}
        </button>
      </form>
    </>
  );
}

const PROVIDER_LABEL = { google: 'loginWithGoogle', microsoft: 'loginWithMicrosoft' } as const;

/** Кнопки Google и Microsoft (Т03.02): только у настроенных служб; адрес входа поставщика и state даёт сервер. */
function ProviderButtons({ lang, onError }: { lang: Lang; onError: (text: string) => void }): ReactNode {
  const [shown, setShown] = useState<Provider[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    void loginProviders().then((r) => {
      if (alive && r.ok) setShown((['google', 'microsoft'] as const).filter((p) => r.data[p]));
    });
    return () => {
      alive = false;
    };
  }, []);

  async function go(p: Provider): Promise<void> {
    setBusy(true);
    const result = await startProviderSignIn(p);
    if (result.ok && typeof result.data.url === 'string') {
      window.location.assign(result.data.url);
      return;
    }
    setBusy(false);
    onError(!result.ok && result.status === 429 ? t(lang, 'tooMany') : t(lang, 'error'));
  }

  if (shown.length === 0) return null;
  return (
    <>
      <p className="auth-or">{t(lang, 'loginOr')}</p>
      <div className="auth-providers">
        {shown.map((p) => (
          <button key={p} type="button" data-testid={`login-${p}`} disabled={busy} onClick={() => void go(p)}>
            {t(lang, PROVIDER_LABEL[p])}
          </button>
        ))}
      </div>
    </>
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
  const [codeStep, setCodeStep] = useState<LoginCodeState | null>(null);

  // Возврат от поставщика: ?step=code — ждём код из приложения; ?error=provider — вход не прошёл.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('error') !== null) setError(t(lang, 'providerError'));
    if (params.get('step') !== 'code') return;
    let alive = true;
    void loginCodeState().then((r) => {
      if (!alive) return;
      const state = r.ok ? loginCodeOf(r.data) : null;
      if (state) setCodeStep(state);
      else setError(t(lang, 'codeExpired'));
    });
    return () => {
      alive = false;
    };
    // Адрес читается один раз при открытии экрана; смена языка его не перечитывает.
  }, []);

  async function submit(e: FormEvent): Promise<void> {
    e.preventDefault();
    setBusy(true);
    setError('');
    const result = await signIn(email, password);
    setBusy(false);
    if (result.ok) {
      const state = loginCodeOf(result.data);
      if (state) {
        setPassword('');
        setCodeStep(state);
        return;
      }
      signedIn();
      return;
    }
    setError(result.status === 429 ? t(lang, 'tooMany') : result.status === 401 || result.status === 400 ? t(lang, 'loginError') : t(lang, 'error'));
  }

  if (codeStep !== null) {
    return (
      <>
        <LangSwitch lang={lang} setLang={setLang} />
        <Card title={t(lang, 'codeTitle')}>
          <CodeStep
            lang={lang}
            state={codeStep}
            onRestart={() => {
              setCodeStep(null);
              setError('');
              window.history.replaceState(null, '', LOGIN_PATH);
            }}
          />
        </Card>
      </>
    );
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
        <ProviderButtons lang={lang} onError={setError} />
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
  const [codeStep, setCodeStep] = useState<LoginCodeState | null>(null);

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
      // Запасной код шаг кода из приложения не обходит (карточка 1.8, docs/decisions/stage-1.md).
      const state = loginCodeOf(result.data);
      if (state) {
        setPassword('');
        setCodeStep(state);
        return;
      }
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

  if (codeStep !== null) {
    return (
      <Card title={t(lang, 'codeTitle')}>
        <CodeStep lang={lang} state={codeStep} onRestart={() => navigate(LOGIN_PATH)} />
      </Card>
    );
  }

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
    void (async () => {
      const r = await installStatus();
      if (!alive) return;
      if (!r.ok) return setState({ step: 'error' });
      if (r.data.open) return setState({ step: 'master' });
      if (r.data.pending !== true) return setState({ step: 'closed' });
      // Этот браузер создал Мастера, но не отметил «код сохранён» (карточка 1.12): показанный код не хранится,
      // поэтому выпускается новый, а прежний гаснет.
      const code = await reissueInstallCode();
      if (alive) setState(code.ok ? { step: 'code', code: code.data.recoveryCode } : { step: 'closed' });
    })();
    return () => {
      alive = false;
    };
  }, []);

  async function confirmSaved(): Promise<void> {
    setBusy(true);
    setError('');
    const r = await confirmInstallCode();
    setBusy(false);
    if (r.ok) setState({ step: 'done' });
    else setError(failureText(lang, r));
  }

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
          {error !== '' && (
            <p className="auth-error" role="alert">
              {error}
            </p>
          )}
          <button className="primary" type="button" data-testid="installer-next" disabled={!saved || busy} onClick={() => void confirmSaved()}>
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
