// План в открытом чате из двух частей (карточка 6.138, Т19.01; вид — #605 8142104844 и условия П1–П4 8142180592): открытое коллегам
// закрыто общим ключом, а закрытые им места лежат внутри отдельным шифротекстом под ключом автора. Здесь — чтение, чистые
// функции; хранилище — tasks.ts.
import { isPersonalForm } from './personal-key.js';
import type { TaskDoc, TaskField, TaskItem, TaskMaterial } from './task-rules.js';
import { LOST_PART } from './task-view.js';

/** formatVersion строки, у которой закрытые места отдельно. */
export const SPLIT_FORMAT_VERSION = 2;

/** Место в задаче: '' — сама задача, '2.1' — пункт; 'given.0' — материал из «дано», он закрыт целиком. */
interface Place {
  readonly path: string;
  readonly field: TaskField | 'material';
}

export interface SplitTask {
  /** Задача, где на закрытых местах null, а от материала остался только номер ответа. */
  readonly doc: TaskDoc;
  readonly closed: readonly Place[];
  /** Шифротекст закрытых мест: только ключ автора. */
  readonly own: Buffer;
}

const FIELDS: readonly unknown[] = ['aim', 'deliverable', 'doneWhen', 'result', 'decision'];
/** Файл материала, о котором уже ничего не узнать: такого нет ни у кого. */
const NO_FILE = '00000000-0000-0000-0000-000000000000';
const broken = (what: string): Error => new Error(`задача из двух частей: ${what}`);
const keyOf = (p: Place): string => `${p.path} ${p.field}`;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Разобрать строку; sealed — как она лежала. Снаружи только общий ключ, внутри только ключ автора. */
export function readSplit(sealed: Uint8Array, raw: unknown): SplitTask {
  if (isPersonalForm(sealed)) throw broken('строка не под общим ключом');
  if (!isObject(raw) || !isObject(raw['doc']) || !Array.isArray(raw['closed']) || typeof raw['own'] !== 'string') throw broken('неверный вид');
  const own = Buffer.from(raw['own'], 'utf8');
  if (!isPersonalForm(own)) throw broken('закрытое не под ключом автора');
  return { doc: raw['doc'] as unknown as TaskDoc, closed: raw['closed'] as Place[], own };
}

/** Закрытые места из расшифрованной части: они обязаны быть от этой же задачи этого же чата (П2) и сойтись с closed. */
function valuesOf(task: SplitTask, home: { readonly chatId: string; readonly number: number }, part: unknown): Map<string, unknown> {
  if (!isObject(part) || !Array.isArray(part['places'])) throw broken('неверный вид закрытого');
  if (part['chatId'] !== home.chatId || part['number'] !== home.number) throw broken('закрытое от другой задачи');
  const values = new Map<string, unknown>();
  for (const p of part['places'] as (Place & { value?: unknown })[]) {
    const m = p.value;
    const good = p.field === 'material' ? isObject(m) && typeof m['fileId'] === 'string' && typeof m['scope'] === 'string' : typeof m === 'string';
    if (!good || values.has(keyOf(p))) throw broken('неверный вид закрытого');
    values.set(keyOf(p), m);
  }
  if (values.size !== task.closed.length || !task.closed.every((p) => values.has(keyOf(p)))) throw broken('части не сходятся');
  return values;
}

function nodeAt(doc: TaskDoc, { path, field }: Place): TaskDoc | TaskItem {
  if (!FIELDS.includes(field) || (field === 'aim' && path !== '')) throw broken('нет такого поля');
  let node: TaskDoc | TaskItem | undefined = doc;
  for (const n of path === '' ? [] : path.split('.')) node = node?.items[Number(n) - 1];
  if (node === undefined) throw broken('нет такого пункта');
  return node;
}

/**
 * Собрать задачу; кому что видно, решает потом viewTask, как у любой другой (П3). part — расшифрованные закрытые места; undefined — ключа
 * автора больше нет, места остаются закрытыми.
 */
export function joinSplit(task: SplitTask, home: { readonly chatId: string; readonly number: number }, part: unknown): TaskDoc {
  const doc = structuredClone(task.doc);
  const values = part === undefined ? null : valuesOf(task, home, part);
  for (const place of task.closed) {
    const value = values?.get(keyOf(place));
    if (place.field === 'material') {
      const i = Number(/^given\.(\d+)$/.exec(place.path)?.[1] ?? -1);
      const left = doc.given.materials[i];
      if (left === undefined) throw broken('нет такого материала');
      doc.given.materials[i] = values === null ? { fileId: NO_FILE, scope: '', writtenIn: LOST_PART } : { ...(value as TaskMaterial), writtenIn: left.writtenIn };
      continue;
    }
    const node = nodeAt(doc, place);
    if (values === null) node.writtenIn[place.field] = LOST_PART;
    else (node as TaskDoc)[place.field] = value as string;
  }
  return doc;
}
