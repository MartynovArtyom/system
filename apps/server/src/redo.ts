// Возврат ответа на переделку (карточка 6.44; Т07.28, механизм для Т07.20). Законченный ответ проходит проверки Системы; нарушение —
// тот же запрос с черновиком и тем, что не выполнено. Смысла ответа Система не судит: проверка видит только то, что сделано.
import { describeRead, UNSTATED_IS_WHOLE, unreadMaterials, type ChatMessage, type NotAccepted, type TaskRead } from '@system/db';
import type { ModelRequest } from './chats.js';
import { FILE_TOOLS, READ_FILE } from './file-tools.js';
import type { TaskSight } from './task.js';

/** Сколько раз ответ возвращается (Т07.20). */
export const REDO_MAX = 2;

/**
 * Видит ли человек черновик, пока ответ переделывается. Вопрос у владельца (#319). true — текст идёт сразу, непринятый
 * заменяется новым; false — текст последнего круга виден только после проверки.
 */
export const SHOW_DRAFTS: boolean = true;

/** Нарушение: что записать у ответа и, в tell, что сказать модели. */
export interface Violation extends NotAccepted {
  readonly tell: string;
}

/** Вызов инструмента в этом ответе; ok — выполнен. */
export interface MadeCall {
  readonly name: string;
  readonly args: unknown;
  readonly ok: boolean;
}

/** Законченный ответ, чей бы он ни был: чата или шага процесса. */
export interface FinishedAnswer {
  /** Текст последнего круга: то, что проверяется. */
  readonly text: string;
  /** Все вызовы инструментов за ответ по порядку, вместе с возвращёнными вариантами. */
  readonly calls: readonly MadeCall[];
}

/** Ответ в чате: ещё задачи и прочитанное. */
export interface CheckedAnswer extends FinishedAnswer {
  readonly tasks: TaskSight;
  readonly reading: TaskRead;
  /** Знаков из файлов, отданных инструментами в этом ответе. */
  readonly fileChars: number;
}

/** Проверка ответа. Признаки скиллов (Т07.18, карточка 6.8) добавляются в этот же список. */
export type AnswerCheck<A extends FinishedAnswer = CheckedAnswer> = (answer: A) => readonly Violation[] | Promise<readonly Violation[]>;

/**
 * Материал задачи не дочитан, хотя прочитать можно было. Задача в один шаг должна закончиться этим ответом, любую другую модель
 * пыталась закрыть сама. Предел чтения за ответ исчерпан — не нарушение: дочитывается в следующем (Т07.28).
 */
export const readingCheck: AnswerCheck = ({ tasks, reading, fileChars }) => {
  if (fileChars >= FILE_TOOLS.answerMax) return [];
  const say = (what: string, files: string): Violation => ({
    rule: 'not-read',
    tell: `${what} is not finished: its material was not read as far as the task says (${files}). Read the rest with ${READ_FILE}, then finish the task.`,
  });
  const open = [...tasks.tasks.values()]
    .filter((t) => t.status === 'working' && (t.doc.items.length === 0 || tasks.unread.has(t.number)))
    .flatMap((t) => {
      const left = unreadMaterials(t.doc, reading);
      if (left.length === 0) return [];
      const files = left.map((m) => `file ${m.fileId}: ${describeRead(m.read)}`).join('; ');
      return [say(`Task T${t.number}`, files)];
    });
  return tasks.unopened === null ? open : [...open, say('The task you tried to record', tasks.unopened)];
};

/**
 * Будет ли что проверять, когда ответ закончится (Т07.44): задача в работе или закрываемая этим ответом, у которой известно, сколько
 * прочитать. Иначе пометка «проверяется» мелькала бы и у ответа на «привет». Признаки скиллов (6.8) добавятся сюда же.
 */
export const toBeChecked = (tasks: TaskSight, answerId: string): boolean =>
  [...tasks.tasks.values()].some(
    (t) => (t.status === 'working' || t.doc.closingIn === answerId) && t.doc.given.materials.some((m) => m.need !== undefined || UNSTATED_IS_WHOLE),
  );

/** Задачи, которые этот ответ закрыл, не дочитав материал: так бывает только у Мастера (Т07.61). */
export const closedUnread = (tasks: TaskSight, reading: TaskRead, answerId: string): NotAccepted[] =>
  [...tasks.tasks.values()].some((t) => t.status === 'done' && t.doc.closingIn === answerId && unreadMaterials(t.doc, reading).length > 0) ? [{ rule: 'not-read' }] : [];

/** Записи для ответа: без слов для модели и без повторов. */
export function brokenRules(violations: readonly NotAccepted[]): NotAccepted[] {
  const all = violations.map(({ rule, skillId, version, sign }): NotAccepted => ({
    rule,
    ...(skillId !== undefined ? { skillId } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(sign !== undefined ? { sign } : {}),
  }));
  return [...new Map(all.map((x) => [JSON.stringify(x), x])).values()];
}

export const ALREADY_DONE = 'this was already done earlier in this answer with the same input; it is not done twice';

/** Порядок ключей не важен: модель пишет их как придётся. */
const canonical = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) => (x !== null && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));

/** Такое же действие в этом ответе уже выполнено. */
export const alreadyDone = (calls: readonly MadeCall[], name: string, args: unknown): boolean =>
  calls.some((c) => c.ok && c.name === name && canonical(c.args) === canonical(args));

/** again — тот же запрос с черновиком и тем, что не выполнено; его ответ проверяется снова, с redone на один больше. */
export type Review =
  | { readonly verdict: 'accepted' }
  | { readonly verdict: 'not-accepted'; readonly rules: readonly NotAccepted[] }
  | { readonly verdict: 'again'; readonly rules: readonly NotAccepted[]; readonly request: ModelRequest };

/**
 * Проверить законченный ответ и решить, что дальше (Т07.20). Общее для чата и процесса (6.49): сам ответ, его поток и запись — у того, кто
 * спрашивает.
 */
export async function reviewAnswer<A extends FinishedAnswer>(p: {
  readonly answer: A;
  readonly checks: readonly AnswerCheck<A>[];
  /** Запрос, на который дан ответ. */
  readonly request: ModelRequest;
  /** Инструменты ответа: в последнем круге их в запросе нет, а при переделке они нужны снова. */
  readonly tools: ModelRequest['tools'];
  /** Сколько раз ответ уже вернулся. */
  readonly redone: number;
  /** Оборвался по длине — повтор, скорее всего, оборвётся там же (#322, 7982513781). */
  readonly cutByLength: boolean;
  /** Можно ли платить за ещё одну попытку. Спрашивается, только когда ответ вернулся бы: здесь записывают расход черновика. */
  readonly mayRedo: () => Promise<boolean>;
}): Promise<Review> {
  const broken: Violation[] = [];
  for (const check of p.checks) broken.push(...(await check(p.answer)));
  if (broken.length === 0) return { verdict: 'accepted' };
  const rules = brokenRules(broken);
  if (p.redone >= REDO_MAX || p.cutByLength || !(await p.mayRedo())) return { verdict: 'not-accepted', rules };
  const draft = p.answer.text;
  return {
    verdict: 'again',
    rules,
    request: {
      ...p.request,
      messages: [
        ...p.request.messages,
        ...(draft === '' ? [] : [{ role: 'agent' as const, parts: [{ type: 'text' as const, text: draft }] }]),
        { role: 'person', parts: [{ type: 'text', text: redoNote(broken) }] },
      ],
      ...(p.tools ? { tools: p.tools } : {}),
    },
  };
}

// ---- Непринятый ответ у человека и «Изменить и попробовать ещё раз» (карточка 6.48; Т07.50, Т07.20; договор #323 7989436725) ----

/** Правило, которое человеку не называют: «ответ не прошёл проверку». */
const HIDDEN = { rule: 'hidden' } as const;

/**
 * Что из невыполненного видит человек. Правило скилла названо только тому, кому виден скилл; названия даст 6.8, до неё такое правило
 * закрыто. Сколько их, тоже не видно. Читающему чужой чат причин нет: они о задаче и скиллах владельца.
 */
export function shownRules(rules: readonly NotAccepted[], own: boolean): { readonly rule: string }[] {
  const open = own ? rules.filter((r) => r.skillId === undefined).map(({ rule }) => ({ rule })) : [];
  return open.length < rules.length ? [...open, HIDDEN] : open;
}

/** Что нужно знать о сообщении, чтобы решить о повторе; у идущего ответа — из памяти. */
export type Attempt = Pick<ChatMessage, 'id' | 'role' | 'status' | 'outcome' | 'edited'>;

/**
 * Можно ли изменить запрос и попробовать ещё раз (Т07.50): ответ не принят. Или он сам пришёл взамен прежнего (again) и сорвался либо
 * остановлен: прежней пары в ленте уже нет, и вернуться человеку больше некуда.
 */
export const retryable = (answer: Pick<ChatMessage, 'status' | 'outcome'>, again: boolean): boolean =>
  answer.status === 'done' ? (answer.outcome?.notAccepted ?? []).length > 0 : again && (answer.status === 'error' || answer.status === 'stopped');

/** Последний ответ чата, если его можно повторить, и сообщение человека, на которое он дан; нет — null. */
export function retryTarget<T extends Attempt>(newestFirst: readonly T[]): { readonly answer: T; readonly asked: T } | null {
  const answer = newestFirst[0];
  const asked = newestFirst.find((m) => m.role !== 'agent');
  if (answer?.role !== 'agent' || asked?.role !== 'person') return null;
  return retryable(answer, asked.edited !== null) ? { answer, asked } : null;
}

/** Вызовы из записанных частей ответа, по порядку. */
export function callsIn(parts: ChatMessage['parts']): MadeCall[] {
  const done = new Set(parts.flatMap((p) => (p.type === 'tool-result' && !p.isError ? [p.callId] : [])));
  return parts.flatMap((p) => (p.type === 'tool-call' ? [{ name: p.name, args: p.args, ok: done.has(p.id) }] : []));
}

/** Слова для модели о записанном правиле: черновика и подробностей проверки уже нет. */
const RULE_WORDS: { readonly [rule: string]: string } = {
  'not-read': 'The material of the task was not read as far as the task says. Read the rest before you finish the task.',
};

/** Сколько знаков входных данных сделанного показать модели. */
const DONE_ARGS_MAX = 300;

/** Слова Системы к сообщению, отправленному взамен. rules — что не выполнено в прежнем ответе, done — действия всех прежних попыток. */
export function retryNote(rules: readonly NotAccepted[], done: readonly MadeCall[]): string {
  const words = [...new Set(rules.map((r) => RULE_WORDS[r.rule] ?? `A check of the System did not pass: ${r.rule}.`))];
  return [
    '[Message from the System, not from the person]',
    'The person has sent this request again, perhaps changed; it replaces the earlier one. Answer it as it stands now.',
    ...(words.length > 0 ? ['Your earlier answer was not accepted. What was wrong:', ...words.map((w) => `- ${w}`)] : []),
    ...(done.length > 0 ? ['These actions were already carried out and must not be repeated:', ...done.map((c) => `- ${c.name} ${JSON.stringify(c.args).slice(0, DONE_ARGS_MAX)}`)] : []),
    'Give the whole answer: the earlier one is gone. Do not mention this message. If something cannot be done, say so plainly instead of claiming it is done.',
  ].join('\n');
}

/** Сообщение модели о возврате. Это не слова человека, и сказано это прямо. */
export function redoNote(violations: readonly Violation[]): string {
  return [
    '[Message from the System, not from the person]',
    'Your answer was not accepted and was returned to you. What is wrong:',
    ...violations.map((v) => `- ${v.tell}`),
    'Fix this and give the whole answer again: it replaces the returned one. Do not mention this message. If something cannot be done, say so plainly instead of claiming it is done.',
  ].join('\n');
}
