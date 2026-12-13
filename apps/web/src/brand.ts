import type { Brand } from './api';

/**
 * Оформление компании (Т04.19): бренд меняет только значения токенов, вёрстку не трогает.
 * Основной цвет ставится переменной --brand-primary на <html>; без цвета действует значение по умолчанию из styles.css.
 * Экран входа (карточка 1.3) вызывает ту же функцию.
 */
export function applyBrand(brand: Pick<Brand, 'primary'>): void {
  const root = document.documentElement;
  if (brand.primary) root.style.setProperty('--brand-primary', brand.primary);
  else root.style.removeProperty('--brand-primary');
}

/** Язык страницы для чтения экрана и проверок: атрибут lang у <html>. */
export function applyLanguage(lang: string): void {
  document.documentElement.lang = lang;
}
