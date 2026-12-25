// Что из закрытого было в запросе и дошло до ответа (карточка 5.25, #393; Т05.46): собирает закрытые и открытые тексты запроса и
// сверяет ответ с каждым закрытым источником. Сверка — вторая линия: что ответ прочитал сам и что лежало в запросе, решают записи.
import type { ChatMessage, FilePart, Forbidden, MessagePart, TaskWriting } from '@system/db';
import { echoesOf, textSet } from './closed-text.js';
import { withoutClosedLines } from './closed-recall.js';
import type { HistoryItem } from './memory.js';

/** Кусок закрытого текста и источники, из-за которых он закрыт. */
interface ClosedPiece {
  readonly sources: readonly string[];
  readonly text: string;
}

export interface CheckMaterial {
  readonly forbidden: Forbidden;
  readonly closed: readonly ClosedPiece[];
  readonly open: readonly string[];
}

const wordsOf = (parts: readonly MessagePart[]): string => parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n');
const filesOf = (parts: readonly MessagePart[]): FilePart[] => parts.filter((p) => p.type === 'file');

/**
 * Разложить запрос. history — сообщения, как они ушли модели (с текстом файлов; вместо закрытого — строки 5.27, текст ответа тогда из page); page — они же из базы; asked — слова нового
 * сообщения; summary — пересказ и до какого номера он: был в той части закрытый ответ — закрыт и пересказ.
 */
export function checkMaterial(input: {
  readonly forbidden: Forbidden;
  readonly history: readonly HistoryItem[];
  readonly page: readonly ChatMessage[];
  readonly asked: string;
  readonly summary: { readonly text: string; readonly uptoSeq: number; readonly omitted: readonly number[] } | null;
}): CheckMaterial {
  const { forbidden } = input;
  const answers = new Map(forbidden.answers.map((a) => [a.seq, a.sources]));
  const files = new Set(forbidden.sources.filter((s) => s.kind === 'file').map((s) => s.id));
  const messages = new Map(input.page.map((m) => [m.seq, m]));
  const closed: ClosedPiece[] = [];
  const open: string[] = [input.asked];
  for (const item of input.history) {
    const parts = messages.get(item.seq)?.parts ?? [];
    const shut = answers.get(item.seq) ?? filesOf(parts).map((f) => f.fileId).filter((id) => files.has(id));
    const text = item.role === 'agent' && withoutClosedLines(item.text) === '' ? wordsOf(parts) : withoutClosedLines(item.text);
    if (shut.length === 0 && !answers.has(item.seq)) open.push(text);
    else {
      closed.push({ sources: shut, text });
      // Свои слова человек сказал сам, хоть и рядом с закрытым файлом.
      if (item.role === 'person') open.push(wordsOf(parts));
    }
  }
  const { summary } = input;
  if (summary !== null) {
    const inside = forbidden.answers.filter((a) => a.seq <= summary.uptoSeq && !summary.omitted.includes(a.seq));
    if (inside.length === 0) open.push(summary.text);
    else closed.push({ sources: [...new Set(inside.flatMap((a) => a.sources))], text: summary.text });
  }
  return { forbidden, closed, open };
}

/** Добавить закрытое, записанное в задачах; неизвестно, из какого оно ответа, — как из любого закрытого. */
export function withTasks(material: CheckMaterial, written: readonly TaskWriting[]): CheckMaterial {
  const { answers } = material.forbidden;
  const closed = written.flatMap(({ seq, text }): ClosedPiece[] => {
    const from = seq === null ? answers : answers.filter((a) => a.seq === seq);
    return from.length === 0 ? [] : [{ sources: [...new Set(from.flatMap((a) => a.sources))], text }];
  });
  return { ...material, closed: [...material.closed, ...closed] };
}

/** Ответы, в которых записаны задачи; неизвестно, в каком, — все прежние. */
export const taskRanges = (written: readonly TaskWriting[]): [number, number][] =>
  written.some((w) => w.seq === null) ? [[1, Number.MAX_SAFE_INTEGER - 1]] : [...new Set(written.map((w) => w.seq as number))].map((n) => [n, n]);

/** Номера сообщений, которые вошли в пересказ: все до uptoSeq, кроме пропущенных. */
export function retoldRanges(summary: { readonly uptoSeq: number; readonly omitted: readonly number[] }): [number, number][] {
  const out: [number, number][] = [];
  let from = 1;
  for (const gap of [...new Set(summary.omitted)].filter((n) => n <= summary.uptoSeq).sort((a, b) => a - b)) {
    if (gap > from) out.push([from, gap - 1]);
    from = gap + 1;
  }
  if (from <= summary.uptoSeq) out.push([from, summary.uptoSeq]);
  return out;
}

/** Закрытые источники, которые нашлись в ответе. */
export function usedIn(answer: string, material: CheckMaterial): Forbidden['sources'] {
  const open = textSet(material.open);
  const used = new Set<string>();
  const bySource = new Map<string, string[]>();
  for (const p of material.closed) {
    const key = [...p.sources].sort().join(' ');
    bySource.set(key, [...(bySource.get(key) ?? []), p.text]);
  }
  for (const [key, texts] of bySource) if (echoesOf(answer, textSet(texts), open).length > 0) for (const id of key.split(' ')) used.add(id);
  const nothing = textSet();
  for (const s of material.forbidden.sources) if (s.title !== null && echoesOf(answer, nothing, open, [s.title]).length > 0) used.add(s.id);
  return material.forbidden.sources.filter((s) => used.has(s.id));
}
