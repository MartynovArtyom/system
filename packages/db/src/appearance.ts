// Язык встречи и оформление установки (карточка 1.6); каждое изменение пишется в журнал (карточка 2.2, Т13.02, Т13.04).
import type pg from 'pg';
import type { FieldChange, Journal, JournalActor } from './journal.js';

/** Язык встречи и оформление установки (карточка 1.6). Проверку значений делает сервер; база держит ограничения. */
export interface StoredAppearance {
  readonly language: string;
  readonly primary: string | null;
  readonly logo: { readonly type: string; readonly bytes: Buffer; readonly version: string } | null;
}

export interface AppearanceRepository {
  /** undefined — Мастер ещё ничего не сохранял. */
  get(): Promise<StoredAppearance | undefined>;
  /** Сохранить целиком; что изменилось — запись settings.changed в той же транзакции. Журнал не записал — ничего не сохранено. */
  set(value: StoredAppearance, by: JournalActor): Promise<void>;
}

/**
 * Что изменилось — только изменённые поля, коды вместо фраз (решение тимлида в #76):
 * meeting-language — код языка; brand-color — цвет как введён (#rrggbb) или null; logo — none/set → set/replaced/none (сам файл не пишется).
 * Ничего не сохранялось раньше — «было» = null (язык) и none (логотип).
 */
export function appearanceChange(prev: StoredAppearance | undefined, next: StoredAppearance): Record<string, FieldChange> {
  const out: Record<string, FieldChange> = {};
  const langBefore = prev?.language ?? null;
  if (langBefore !== next.language) out['meeting-language'] = { before: langBefore, after: next.language };
  const colorBefore = prev?.primary ?? null;
  if (colorBefore !== next.primary) out['brand-color'] = { before: colorBefore, after: next.primary };
  const logoBefore = prev?.logo ?? null;
  if (logoBefore === null && next.logo !== null) out['logo'] = { before: 'none', after: 'set' };
  else if (logoBefore !== null && next.logo === null) out['logo'] = { before: 'set', after: 'none' };
  else if (logoBefore !== null && next.logo !== null && logoBefore.version !== next.logo.version) out['logo'] = { before: 'set', after: 'replaced' };
  return out;
}

/** Ключ замка: два одновременных сохранения оформления не дают двух записей с одним и тем же «было». */
const APPEARANCE_LOCK = 1_797_220_001;

export function createAppearance(pool: pg.Pool, journal: Journal): AppearanceRepository {
  type Row = { language: string; primary_color: string | null; logo_type: string | null; logo: Buffer | null; logo_version: string | null };
  const toStored = (row: Row | undefined): StoredAppearance | undefined => {
    if (!row) return undefined;
    const logo = row.logo && row.logo_type && row.logo_version ? { type: row.logo_type, bytes: row.logo, version: row.logo_version } : null;
    return { language: row.language, primary: row.primary_color, logo };
  };
  const SELECT = 'SELECT language, primary_color, logo_type, logo, logo_version FROM installation_appearance WHERE singleton';

  return {
    async get() {
      const r = await pool.query<Row>(SELECT);
      return toStored(r.rows[0]);
    },
    async set(value, by) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        // Прежние значения — под замком, чтобы «было» в журнале совпадало с тем, что заменили.
        await client.query('SELECT pg_advisory_xact_lock($1)', [APPEARANCE_LOCK]);
        const prev = toStored((await client.query<Row>(SELECT)).rows[0]);
        await client.query(
          `INSERT INTO installation_appearance (language, primary_color, logo_type, logo, logo_version)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (singleton) DO UPDATE SET language = EXCLUDED.language, primary_color = EXCLUDED.primary_color,
             logo_type = EXCLUDED.logo_type, logo = EXCLUDED.logo, logo_version = EXCLUDED.logo_version, updated_at = now()`,
          [value.language, value.primary, value.logo?.type ?? null, value.logo?.bytes ?? null, value.logo?.version ?? null],
        );
        const change = appearanceChange(prev, value);
        if (Object.keys(change).length > 0) {
          await journal.record({
            action: 'settings.changed',
            person: { id: by.id, label: by.email },
            object: { type: 'setting', id: 'appearance' },
            change,
          });
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
  };
}
