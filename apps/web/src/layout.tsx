import type { ReactNode } from 'react';
import { useApp } from './app-context';
import type { Key } from './i18n';
import { goBack, navigate, usePath } from './router';
import { TILE_TARGET } from './tiles';

/**
 * Ссылка внутри Системы: настоящий <a href>, клик без перезагрузки страницы.
 * Ссылка на страницу, где человек уже стоит, помечена aria-current="page": это отметка «вы здесь», а не действие.
 */
export function Link(props: { to: string; className?: string; testId?: string; children: ReactNode }): ReactNode {
  const current = usePath() === props.to;
  return (
    <a
      href={props.to}
      aria-current={current ? 'page' : undefined}
      className={props.className}
      data-testid={props.testId}
      onClick={(e) => {
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        navigate(props.to);
      }}
    >
      {props.children}
    </a>
  );
}

/**
 * Коридор слева (UX «Общие элементы»): «Домой», закреплённое вами, «Настройки».
 * Поиска и «Уведомлений» на этом этапе нет (договор в карточке 1.5).
 */
function Corridor(): ReactNode {
  const { tr, tiles, brand } = useApp();
  const pinned = tiles.filter((x) => x.group === 'pinned');
  return (
    <nav className="corridor" aria-label={tr('corridor')} data-testid="corridor">
      {brand.logo && <img className="brand-logo" src={brand.logo} alt={tr('logoAlt')} data-testid="brand-logo" />}
      <Link to="/home" className="corridor-home" testId="nav-home">
        {tr('home')}
      </Link>
      {pinned.length > 0 && (
        <div className="corridor-pinned" data-testid="corridor-pinned">
          <span className="label">{tr('pinnedByYou')}</span>
          <ul>
            {pinned.map((x) => (
              <li key={x.id}>
                <Link to={TILE_TARGET[x.id]} testId={`corridor-pinned-${x.id}`}>
                  {tr(`tile_${x.id}`)}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}
      <Link to="/cabinet/settings" className="corridor-settings" testId="nav-settings">
        {tr('settings')}
      </Link>
    </nav>
  );
}

export interface Crumb {
  label: Key;
  to?: string;
}

/**
 * «← Назад» слева сверху и одна строка пути (UX «Возврат»): назад — туда, откуда пришёл;
 * без истории — на запасную цель. Это не шапка сайта.
 */
function BackBar(props: { fallback: string; crumbs: Crumb[] }): ReactNode {
  const { tr } = useApp();
  return (
    <div className="backbar">
      <button type="button" className="back" data-testid="back" onClick={() => goBack(props.fallback)}>
        {tr('back')}
      </button>
      <nav aria-label={tr('path')} className="crumbs" data-testid="breadcrumbs">
        {props.crumbs.map((c, i) => (
          <span key={i}>
            {i > 0 && <span className="sep"> › </span>}
            {c.to !== undefined && i < props.crumbs.length - 1 ? <Link to={c.to}>{tr(c.label)}</Link> : <span>{tr(c.label)}</span>}
          </span>
        ))}
      </nav>
    </div>
  );
}

/** Сообщение о несохранённой правке (сервер не принял): человек видит сбой, порядок на экране прежний. */
function SaveError(): ReactNode {
  const { saveFailed, tr } = useApp();
  if (!saveFailed) return null;
  return (
    <p className="save-error" role="alert" data-testid="save-error">
      {tr('saveFailed')}
    </p>
  );
}

/** Страница после входа: коридор слева; у всех, кроме главного экрана, «← Назад» и путь. Без шапки и подвала (Т04.15). */
export function Page(props: {
  testId: string;
  title: string;
  titleTestId?: string;
  back?: { fallback: string; crumbs: Crumb[] };
  children: ReactNode;
}): ReactNode {
  return (
    <div className="shell">
      <Corridor />
      <main className="page" data-testid={props.testId}>
        {props.back && <BackBar fallback={props.back.fallback} crumbs={props.back.crumbs} />}
        <h1 data-testid={props.titleTestId}>{props.title}</h1>
        <SaveError />
        {props.children}
      </main>
    </div>
  );
}
