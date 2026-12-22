import type { ReactNode } from 'react';
import { navigate, usePath } from './router';

/**
 * Ссылка внутри Системы: настоящий <a href>, клик без перезагрузки страницы.
 * Ссылка на страницу, где человек уже стоит, помечена aria-current="page": это отметка «вы здесь», а не действие.
 */
export function Link(props: {
  to: string;
  className?: string;
  testId?: string;
  /** Атрибуты data-* самой ссылки. */
  data?: Record<`data-${string}`, string | number | undefined>;
  /** Дополнительно к переходу: например, закрыть панель, из которой пришли. */
  onGo?: () => void;
  children: ReactNode;
}): ReactNode {
  const current = usePath() === props.to;
  return (
    <a
      href={props.to}
      aria-current={current ? 'page' : undefined}
      className={props.className}
      data-testid={props.testId}
      {...props.data}
      onClick={(e) => {
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        props.onGo?.();
        navigate(props.to);
      }}
    >
      {props.children}
    </a>
  );
}
