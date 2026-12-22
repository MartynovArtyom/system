// Карточка 1.8: настройки входа в разделе «Система».
// Э88 «Безопасность», вкладка «Вход» — один переключатель «код из приложения» на всю установку (Т03.10).
// Э84 «Сторонние сервисы» — службы входа Google и Microsoft (Т03.02, Т03.03). Блок почты добавляет карточка 1.4.
// Секретов здесь нет: сервер отдаёт только client id и «secret задан».
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useApp } from './app-context';
import { getLoginSettings, revokeRecoveryCode, saveProvider, setTotpEnabled, type LoginSettings, type Provider } from './auth/api';
import { useConnections } from './chat-model';
import type { Key } from './i18n';
import { Link, Page } from './layout';
import { MODELS_PATH } from './models-path';
import { PRICES_PATH, PricesTab } from './llm-limits';
import { MailServiceBlock } from './people/screens';
import { replace } from './router';

const SYSTEM_CRUMB = { label: 'systemTitle', to: '/system' } as const;

type Load = { state: 'loading' } | { state: 'error' } | { state: 'ready'; settings: LoginSettings };

function useLoginSettings(): [Load, (s: LoginSettings) => void] {
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  useEffect(() => {
    let alive = true;
    void getLoginSettings().then((r) => {
      if (alive) setLoad(r.ok ? { state: 'ready', settings: r.data } : { state: 'error' });
    });
    return () => {
      alive = false;
    };
  }, []);
  return [load, (settings) => setLoad({ state: 'ready', settings })];
}

/** Сбой загрузки — только текст: повторить можно обновлением страницы. */
function LoadState({ load }: { load: Load }): ReactNode {
  const { tr } = useApp();
  if (load.state === 'loading') return <p className="status">{tr('loading')}</p>;
  if (load.state === 'error')
    return (
      <p className="save-error" role="alert">
        {tr('settingsLoadError')}
      </p>
    );
  return null;
}

/** Э88 Безопасность: на этапе 1 только вкладка «Вход» (решение тимлида, #68 комментарий 7679987018). */
export function SecurityScreen(): ReactNode {
  const { tr } = useApp();
  const [load, setSettings] = useLoginSettings();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  async function toggle(on: boolean): Promise<void> {
    setBusy(true);
    setFailed(false);
    const r = await setTotpEnabled(on);
    setBusy(false);
    if (r.ok) setSettings(r.data);
    else setFailed(true);
  }

  return (
    <Page
      testId="system-security"
      title={tr('room_security')}
      back={{ fallback: '/system', crumbs: [SYSTEM_CRUMB, { label: 'room_security' }] }}
    >
      <div className="tabs" role="group">
        {/* Единственная вкладка этапа 1 — выбрана; остальные вкладки Э88 появятся с их строками ТЗ. */}
        <button type="button" data-testid="security-tab-login" aria-pressed="true">
          {tr('securityTabLogin')}
        </button>
      </div>
      <LoadState load={load} />
      {load.state === 'ready' && (
        <section className="block" data-testid="security-login">
          <h2>{tr('totpTitle')}</h2>
          <p className="hint">{tr('totpExplain')}</p>
          <p data-testid="security-totp-state" data-on={String(load.settings.totp)}>
            <strong>{tr(load.settings.totp ? 'totpOn' : 'totpOff')}</strong>
          </p>
          {load.settings.totp ? (
            <button type="button" data-testid="security-totp-disable" disabled={busy} onClick={() => void toggle(false)}>
              {busy ? tr('saving') : tr('totpDisable')}
            </button>
          ) : (
            <button type="button" className="primary" data-testid="security-totp-enable" disabled={busy} onClick={() => void toggle(true)}>
              {busy ? tr('saving') : tr('totpEnable')}
            </button>
          )}
          {failed && (
            <p className="save-error" role="alert">
              {tr('saveFailed')}
            </p>
          )}
        </section>
      )}
      {load.state === 'ready' && <RecoveryCodeBlock />}
    </Page>
  );
}

type Revoke = { state: 'idle' } | { state: 'busy' } | { state: 'shown'; code: string } | { state: 'failed' };

/**
 * Т03.12 (карточка 1.15): Мастер отзывает запасной код. Прежний гаснет сразу, новый показывается один раз —
 * до «Я сохранил код» → «Готово»; после этого его на экране нет и сервер его больше не отдаёт.
 */
function RecoveryCodeBlock(): ReactNode {
  const { tr } = useApp();
  const [revoke, setRevoke] = useState<Revoke>({ state: 'idle' });
  const [saved, setSaved] = useState(false);

  async function run(): Promise<void> {
    setRevoke({ state: 'busy' });
    setSaved(false);
    const r = await revokeRecoveryCode();
    setRevoke(r.ok ? { state: 'shown', code: r.data.recoveryCode } : { state: 'failed' });
  }

  return (
    <section className="block" data-testid="security-recovery">
      <h2>{tr('recoveryTitle')}</h2>
      {revoke.state === 'shown' ? (
        <>
          <p>{tr('recoveryRevoked')}</p>
          <p className="auth-code" data-testid="security-recovery-new-code">
            {revoke.code}
          </p>
          <label className="auth-check">
            <input type="checkbox" data-testid="security-recovery-new-code-saved" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
            {tr('codeSaved')}
          </label>
          <button type="button" className="primary" data-testid="security-recovery-done" disabled={!saved} onClick={() => setRevoke({ state: 'idle' })}>
            {tr('done')}
          </button>
        </>
      ) : (
        <>
          <p className="hint">{tr('recoveryExplain')}</p>
          <button type="button" data-testid="security-recovery-revoke" disabled={revoke.state === 'busy'} onClick={() => void run()}>
            {revoke.state === 'busy' ? tr('saving') : tr('recoveryRevoke')}
          </button>
          {revoke.state === 'failed' && (
            <p className="save-error" role="alert">
              {tr('saveFailed')}
            </p>
          )}
        </>
      )}
    </section>
  );
}

const PROVIDERS: Provider[] = ['google', 'microsoft'];

type SaveState = { state: 'idle' } | { state: 'saving' } | { state: 'saved' } | { state: 'error'; error: string };

function ProviderBlock({ provider, settings, onSaved }: { provider: Provider; settings: LoginSettings | null; onSaved: (s: LoginSettings) => void }): ReactNode {
  const { tr } = useApp();
  const current = settings?.[provider];
  const [open, setOpen] = useState(false);
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [save, setSave] = useState<SaveState>({ state: 'idle' });

  function toggle(): void {
    if (!open) {
      setClientId(current?.clientId ?? '');
      setClientSecret('');
      setSave({ state: 'idle' });
    }
    setOpen(!open);
  }

  async function submit(e: FormEvent): Promise<void> {
    e.preventDefault();
    setSave({ state: 'saving' });
    const r = await saveProvider(provider, clientId.trim(), clientSecret);
    if (r.ok) {
      setClientSecret('');
      setSave({ state: 'saved' });
      onSaved(r.data);
      return;
    }
    setSave({ state: 'error', error: r.error });
  }

  const configured = current !== undefined && current.clientId !== '' && current.hasSecret;
  const errorText =
    save.state !== 'error' ? '' : save.error === 'bad-client-id' ? tr('badClientId') : save.error === 'bad-secret' ? tr('badSecret') : tr('saveFailed');

  return (
    <li className="service">
      <button type="button" className="service-head" data-testid={`services-${provider}`} aria-expanded={open} onClick={toggle}>
        <strong>{tr(`service_${provider}`)}</strong>
        {settings !== null && <span className="hint">{tr(configured ? 'serviceOn' : 'serviceOff')}</span>}
      </button>
      {open && (
        <form className="auth-form service-form" noValidate onSubmit={(e) => void submit(e)}>
          <label>
            {tr('clientId')}
            <input
              data-testid={`${provider}-client-id`}
              autoComplete="off"
              spellCheck={false}
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
            />
            <span className="hint">{tr('serviceEmptyHint')}</span>
          </label>
          <label>
            {tr('clientSecret')}
            <input
              data-testid={`${provider}-client-secret`}
              type="password"
              autoComplete="off"
              value={clientSecret}
              onChange={(e) => setClientSecret(e.target.value)}
            />
            {current?.hasSecret === true && <span className="hint">{tr('clientSecretKeep')}</span>}
          </label>
          <p className="hint">
            {tr('serviceRedirect')}: <code>{`${window.location.origin}/api/auth/callback/${provider}`}</code>
          </p>
          {errorText !== '' && (
            <p className="auth-error" role="alert">
              {errorText}
            </p>
          )}
          {save.state === 'saved' && (
            <p role="status" data-testid={`${provider}-saved`}>
              {tr('saved')}
            </p>
          )}
          <button type="submit" className="primary" data-testid={`${provider}-save`} disabled={save.state === 'saving'}>
            {save.state === 'saving' ? tr('saving') : tr('save')}
          </button>
        </form>
      )}
    </li>
  );
}

/** Э84 Сторонние сервисы: блоки служб входа (1.8) и почтового сервиса (1.4); каждый блок открывает свою форму. */
export type ServicesTab = 'services' | 'prices';
export const SERVICES_PATH = '/system/services';

/**
 * Ряд вкладок Э84 (карточка 3.20, #217 7923476060 п. 3; UX ред. 497, строка решений 42): «Сервисы» и «Цены моделей».
 * Вкладка не уводит со страницы и не добавляет шаг в историю — как вкладки «Настроек».
 */
function ServicesTabs({ tab }: { tab: ServicesTab }): ReactNode {
  const { tr } = useApp();
  const tabs: { id: ServicesTab; to: string; label: Key }[] = [
    { id: 'services', to: SERVICES_PATH, label: 'servicesTabServices' },
    { id: 'prices', to: PRICES_PATH, label: 'servicesTabPrices' },
  ];
  return (
    <nav className="tabs" role="tablist" aria-label={tr('servicesTabs')}>
      {tabs.map((x) => (
        <a
          key={x.id}
          href={x.to}
          role="tab"
          aria-selected={tab === x.id}
          aria-current={tab === x.id ? 'page' : undefined}
          data-testid={`services-tab-${x.id}`}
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

export function ServicesScreen({ tab = 'services' }: { tab?: ServicesTab }): ReactNode {
  const { tr } = useApp();
  return (
    <Page
      testId="system-services"
      title={tr('room_services')}
      back={{ fallback: '/system', crumbs: [SYSTEM_CRUMB, { label: 'room_services' }] }}
    >
      <ServicesTabs tab={tab} />
      {tab === 'prices' ? <PricesTab /> : <ServicesContent />}
    </Page>
  );
}

/** Модели (З12, Т01.05): подключения человек ведёт у себя в настройках, здесь — их число и вход туда. */
function ModelsBlock(): ReactNode {
  const { tr } = useApp();
  const { conns } = useConnections();
  const own = conns?.filter((c) => !c.shared).length;
  return (
    <section className="block service">
      <Link to={MODELS_PATH} className="service-head" testId="services-llm" data={{ 'data-count': own }}>
        <strong>{tr('servicesLlm')}</strong>
        {conns !== null && <span className="hint">{conns.length === 0 ? tr('servicesLlmNone') : `${tr('servicesLlmOwn')}: ${own}`}</span>}
      </Link>
    </section>
  );
}

function ServicesContent(): ReactNode {
  const { tr } = useApp();
  const [load, setSettings] = useLoginSettings();
  const settings = load.state === 'ready' ? load.settings : null;
  return (
    <>
      <LoadState load={load} />
      <section className="block" data-testid="services-login">
        <h2>{tr('servicesLogin')}</h2>
        <ul className="list">
          {PROVIDERS.map((p) => (
            <ProviderBlock key={p} provider={p} settings={settings} onSaved={setSettings} />
          ))}
        </ul>
      </section>
      {/* Почтовый сервис (карточка 1.4): самостоятельный блок рядом со службами входа. */}
      <MailServiceBlock />
      <ModelsBlock />
    </>
  );
}
