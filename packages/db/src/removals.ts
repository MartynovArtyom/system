// Список стёртого и снятых прав (карточка 7.11, #652; Т01.23): по нему подъём базы из копии не возвращает стёртое и снятое.
// Строку кладёт триггер основной базы той же операцией, что и действие (миграция removal). Здесь — перенос в базу журнала, где строка
// получает сплошной номер и отпечаток прошлой; третья копия, файлы рядом с резервными копиями, — у сервера (removal-files.ts).
// Список целиком нужен только применению после подъёма: ни агенту, ни экрану он не отдаётся.
import { createHash } from 'node:crypto';
import type pg from 'pg';

/** Строка списка. subject и state — текст jsonb, как его пишет база: от него считается отпечаток. */
export interface Removal {
  readonly number: number;
  readonly id: string;
  /** Время действия, UTC, до микросекунды. */
  readonly at: string;
  readonly kind: string;
  readonly subject: string;
  /** Что действует теперь; null — предмета или права больше нет. */
  readonly state: string | null;
  /** Какие секреты сменились: имена столбцов. */
  readonly changed: readonly string[];
  readonly hash: string;
}

type NewRemoval = Omit<Removal, 'number' | 'hash'>;

/** Список в базе журнала. */
export interface RemovalStore {
  /** Дописать строки по порядку; уже перенесённые узнаются по id. Возвращает номер каждой. */
  add(rows: readonly NewRemoval[]): Promise<Map<string, number>>;
  /** Строки с номерами от from до to включительно. */
  range(from: number, to: number): Promise<Removal[]>;
  /** Номер последней строки; 0 — список пуст. */
  last(): Promise<number>;
  /** id первой строки — имя этого списка: у другой установки и у списка, начатого заново, оно другое. */
  origin(): Promise<string | null>;
}

export interface Removals extends Pick<RemovalStore, 'range' | 'last' | 'origin'> {
  /** Перенести новые строки основной базы в базу журнала. Возвращает, сколько перенесено. */
  carry(): Promise<number>;
}

/** Отпечаток строки: от прошлого отпечатка (у первой — пусто) и всего её содержимого. */
export function removalHash(previous: string, row: Omit<Removal, 'hash'>): string {
  return createHash('sha256')
    .update(JSON.stringify([previous, row.number, row.id, row.at, row.kind, row.subject, row.state, row.changed]))
    .digest('hex');
}

const AT = `to_char("at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "at"`;
const ROW = `"id", ${AT}, "kind", "subject"::text AS "subject", "state"::text AS "state", "changed"`;
/** Строк за один заход переноса. */
const BATCH = 1000;
/** Замок писателя списка в базе журнала: номера и отпечатки ставит один. */
const WRITER_LOCK = 652_001;

export function createRemovalStore(pool: pg.Pool): RemovalStore {
  return {
    async add(rows) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock($1)', [WRITER_LOCK]);
        const known = await client.query<{ id: string; number: string }>('SELECT id, number FROM removal WHERE id = ANY($1::uuid[])', [rows.map((r) => r.id)]);
        const numbers = new Map(known.rows.map((r) => [r.id, Number(r.number)]));
        const last = (await client.query<{ number: string; hash: string }>('SELECT number, hash FROM removal ORDER BY number DESC LIMIT 1')).rows[0];
        let number = Number(last?.number ?? 0);
        let hash = last?.hash ?? '';
        const fresh: Removal[] = [];
        for (const row of rows) {
          if (numbers.has(row.id)) continue;
          number += 1;
          hash = removalHash(hash, { ...row, number });
          numbers.set(row.id, number);
          fresh.push({ ...row, number, hash });
        }
        await client.query(
          `INSERT INTO removal (number, id, at, kind, subject, state, changed, hash)
           SELECT x.number, x.id, x.at, x.kind, x.subject::jsonb, x.state::jsonb, ARRAY(SELECT jsonb_array_elements_text(x.changed)), x.hash
             FROM jsonb_to_recordset($1::jsonb) AS x(number bigint, id uuid, at timestamptz, kind text, subject text, state text, changed jsonb, hash text)`,
          [JSON.stringify(fresh)],
        );
        await client.query('COMMIT');
        return numbers;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },

    async range(from, to) {
      const r = await pool.query<Omit<Removal, 'number'> & { number: string }>(`SELECT "number", ${ROW}, "hash" FROM removal WHERE number BETWEEN $1 AND $2 ORDER BY number`, [from, to]);
      return r.rows.map((row) => ({ ...row, number: Number(row.number) }));
    },

    async last() {
      const r = await pool.query<{ n: string }>('SELECT coalesce(max(number), 0) AS n FROM removal');
      return Number(r.rows[0]?.n ?? 0);
    },

    async origin() {
      const r = await pool.query<{ id: string }>('SELECT id FROM removal WHERE number = 1');
      return r.rows[0]?.id ?? null;
    },
  };
}

/**
 * Отметить перенесённые. Обычно номера ещё нет или он тот же. Другой бывает после подъёма из копии с дырой (отметка одной строки не успела):
 * тогда прежний номер сначала снимается и у неё, и у соседа, который новый занимает; соседа по id узнает следующий заход.
 */
async function mark(pool: pg.Pool, numbers: ReadonlyMap<string, number>): Promise<void> {
  const values = [[...numbers.keys()], [...numbers.values()]];
  const rows = 'FROM unnest($1::uuid[], $2::bigint[]) AS x("id", "number")';
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`UPDATE "removal" r SET "number" = NULL ${rows} WHERE r."number" = x."number" AND r."id" <> x."id"`, values);
    await client.query(`UPDATE "removal" r SET "number" = NULL ${rows} WHERE r."id" = x."id" AND r."number" <> x."number"`, values);
    await client.query(`UPDATE "removal" r SET "number" = x."number" ${rows} WHERE r."id" = x."id" AND r."number" IS NULL`, values);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export function createRemovals(pool: pg.Pool, store: RemovalStore): Removals {
  return {
    range: store.range,
    last: store.last,
    origin: store.origin,

    async carry() {
      let carried = 0;
      for (;;) {
        // Операции заканчиваются не по порядку номеров seq, поэтому перенесённая строка отмечается сама, а не границей «всё до N». У одного
        // предмета порядок верный: второе действие ждёт конца первого, и его строки раньше первой не бывает.
        // Журнал в копии не входит: после подъёма на новом сервере он пуст, а строки здесь уже с номерами. Такие, старше последней в журнале,
        // несутся снова и первыми, по номеру: номера, отпечатки и имя списка выходят прежними.
        const r = await pool.query<NewRemoval>(`SELECT ${ROW} FROM "removal" WHERE "number" IS NULL OR "number" > $1 ORDER BY "number" NULLS LAST, "seq" LIMIT ${BATCH}`, [await store.last()]);
        if (r.rows.length === 0) return carried;
        await mark(pool, await store.add(r.rows));
        carried += r.rows.length;
      }
    },
  };
}

/**
 * Отметить то, чего база сама не видит: например, ключ личного стёрт из хранилища. Отметка фиксируется в базе ДО самого действия:
 * обрыв между ними оставит лишнюю отметку, а не потеряет нужную. Номера и признаки, не имена и не тексты.
 */
export async function noteRemoval(tx: pg.Pool | pg.PoolClient, kind: string, subject: Readonly<Record<string, string | number>>, state: Readonly<Record<string, string | number | boolean | null>> | null): Promise<void> {
  await tx.query('INSERT INTO "removal" ("kind", "subject", "state") VALUES ($1, $2, $3)', [kind, JSON.stringify(subject), state === null ? null : JSON.stringify(state)]);
}
