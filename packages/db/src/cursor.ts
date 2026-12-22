// Курсор страниц: общий для списка чатов (3.1) и уведомлений (4.1).
import { isUuid } from './journal.js';

/**
 * Курсор списков чатов и уведомлений: время строки и id — непрозрачная строка. Время — строкой из базы
 * с микросекундами (UTC, SORT_AT_TEXT), без JS Date: Date режет до миллисекунд, и чат между усечённым и настоящим
 * временем последней строки страницы пропал бы (возврат робота, решение #183, 7906756651).
 */
const CURSOR_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export function encodeCursor(at: string, id: string): string {
  return Buffer.from(JSON.stringify([at, id]), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string): { at: string; id: string } | null {
  try {
    const v: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Array.isArray(v) || v.length !== 2 || typeof v[0] !== 'string' || typeof v[1] !== 'string' || !isUuid(v[1])) return null;
    if (!CURSOR_AT.test(v[0]) || Number.isNaN(new Date(v[0]).getTime())) return null;
    return { at: v[0], id: v[1] };
  } catch {
    return null;
  }
}
