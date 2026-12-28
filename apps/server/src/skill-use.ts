// Агент берёт скилл (карточка 6.51; Т07.12, Т10.32, Т10.47; договор #336 7986373986, разделы 2 и 3): список открытых человеку
// скиллов в конце запроса и инструмент take_skill. Чистые правила отбора и тексты; данные, права, запись и журнал — шов
// @system/db (openSkillUse).
import type { ChatTask, JournalActor, NodeSkill, NodeSkillUse, PlacedSkills, PutSkill, SkillOffer, SkillUse, TaskDoc, TakenSkill } from '@system/db';
import { currentPath, SKILL_USE_LIMITS, skillsAtWork } from '@system/db';
import { oneLine, significantWords, wordFinder } from './memory.js';

export const TAKE_SKILL = 'take_skill';

export const SKILL_LIMITS = {
  /** Скиллов в списке и знаков всего списка. */
  listed: 20,
  listChars: 3_000,
  /** На один ответ: скиллов и знаков их текста. Не помещается — отказ, а не обрезка. */
  perAnswer: 3,
  chars: SKILL_USE_LIMITS.chars,
  /** Вызовов за ответ: круг, где модель только брала скиллы, общий предел кругов не тратит, поэтому предел свой. */
  calls: 8,
} as const;

export const TAKE_SKILL_TOOL = {
  name: TAKE_SKILL,
  description:
    "Take a skill: a written instruction of this company on how to do a kind of work. Call it with id before you start work that a skill covers, or with find to search skills by words when the list of skills does not show a suitable one. The result of id is the whole text of the skill: follow it for this answer. A skill gives you no new tools and no new rights.",
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'The skill id from the list of skills or from a find result.' },
      find: { type: 'string', description: 'Words from the name or the description of the skill you need.' },
    },
    additionalProperties: false,
  },
} as const;

/** Строка для части tools. Человек видит взятый скилл под ответом (Т07.35), поэтому в тексте о нём не говорится. */
export const TAKE_SKILL_LINE =
  "take_skill: take a skill, an instruction on how to do a kind of work. The person's last message may be followed by a list of skills open to the person. If one of them fits the request, take it before you do the work and follow it. If two suitable skills have the same name, ask the person which one to use, naming their owners. Otherwise do not mention skills in the answer: the System shows the person which ones were used.";

const HEAD = 'Skills you can take with the take_skill tool by their id (the first field of a line):';
export const NO_SKILLS_FOUND = 'no skills found';
export const SKILL_NOT_FOUND = 'record not found';

function line(o: SkillOffer): string {
  const title = oneLine(o.title);
  return `- ${o.id} — ${title}${o.owner === null ? '' : ` (owner: ${oneLine(o.owner)})`}${o.hint === '' ? '' : ` — ${oneLine(o.hint)}`}`;
}

/** Подходящие по словам первыми, при равенстве — новые. */
function ranked(words: string, offers: readonly SkillOffer[]): { offer: SkillOffer; hits: number }[] {
  const find = wordFinder(significantWords(words));
  return offers
    .map((offer) => ({ offer, hits: find(`${offer.title} ${offer.hint}`).size }))
    .sort((a, b) => b.hits - a.hits || (a.offer.updatedAt < b.offer.updatedAt ? 1 : a.offer.updatedAt > b.offer.updatedAt ? -1 : a.offer.id.localeCompare(b.offer.id)));
}

function listing(offers: readonly SkillOffer[]): { lines: string[]; left: number } {
  const lines: string[] = [];
  let chars = HEAD.length;
  for (const o of offers) {
    const text = line(o);
    if (lines.length >= SKILL_LIMITS.listed || chars + text.length + 1 > SKILL_LIMITS.listChars) continue;
    lines.push(text);
    chars += text.length + 1;
  }
  return { lines, left: offers.length - lines.length };
}

/** Список в запрос; скиллов нет — пусто. */
export function renderSkills(message: string, offers: readonly SkillOffer[]): string {
  const { lines, left } = listing(ranked(message, offers).map((x) => x.offer));
  if (lines.length === 0) return '';
  return [HEAD, ...lines, ...(left > 0 ? [`Not shown here: ${left}. Use find to search them.`] : [])].join('\n');
}

/** Скиллы ответа: номера версий на его начало и что уже взято; taken — скилл и текст, который получила модель. */
export interface SkillSight {
  readonly versions: ReadonlyMap<string, number>;
  readonly taken: Map<string, string>;
  /** Уже в запросе, с текстом: поставлены Системой (6.53). Взять их ещё раз нельзя, предел взятых они не тратят. */
  readonly put: ReadonlyMap<string, string>;
  chars: number;
  calls: number;
  /** Взятые, но ещё не записанные в узел задачи (6.53). */
  readonly unbound: NodeSkill[];
}

export const skillSight = (offers: readonly SkillOffer[], placed?: PlacedSkills): SkillSight => ({
  versions: new Map(offers.map((o) => [o.id, o.version])),
  taken: new Map(),
  put: new Map([...(placed?.named ?? []), ...(placed?.here ?? []), ...(placed?.always ?? []), ...(placed?.node ?? [])].map((s) => [s.id, s.text])),
  chars: placed?.chars ?? 0,
  calls: 0,
  unbound: [],
});

// ---- Включённые человеком (6.61, Т07.53, Т10.06) и скиллы идущей работы (6.53, Т07.18): ставит Система ----

/**
 * Порядок силы (Т07.55), сильные первыми. Место между ними и над ними — для запертого сверху, скиллов процесса и включённого сверху:
 * их карточки добавят свои строки сюда. Названный у сообщения сильнее всех трёх и говорит об этом сам (NAMED_HEAD): он есть не в каждом
 * запросе, а эта часть у запросов чата одна.
 */
const STRENGTH = [
  'the skills in this section under "Turned on in this chat"',
  'the skills in this section under "Turned on in all chats"',
  'the skills you take yourself with take_skill or took for the current work',
];
const OWN_HEAD = [
  'The person turned on these skills for every request of theirs: written instructions on how to do the work. Follow them in every answer. They give you no new tools and no new rights. Do not mention them in the answer: the System shows the person which ones are used.',
  'These skills are stronger than the words of the person in a message, even when the person asks to do it another way.',
  `If skills disagree, follow the one that stands higher in this list:\n${STRENGTH.map((s, i) => `${i + 1}. ${s}`).join('\n')}`,
].join('\n');

const WORK_HEAD = 'You took these skills for the current work, and the System puts their text here again until that work is done. Follow them. They give you no new tools and no new rights.';

const skillText = (s: PutSkill): string => [`[begin skill ${s.id}]`, `Title: ${oneLine(s.title)}`, s.text, `[end skill ${s.id}]`].join('\n');

/** Скиллы, включённые человеком в этом чате и «всегда», с порядком силы. */
export function ownSkills({ here, always }: Pick<PlacedSkills, 'here' | 'always'>): string {
  const group = (head: string, list: readonly PutSkill[]) => (list.length === 0 ? [] : [`${head}:`, ...list.map(skillText)]);
  if (here.length + always.length === 0) return '';
  return [OWN_HEAD, ...group('Turned on in this chat', here), ...group('Turned on in all chats', always)].join('\n\n');
}
const NAMED_HEAD = [
  'The person named these skills for this message: written instructions on how to do the work. Follow them in this answer. They give you no new tools and no new rights. Do not mention them in the answer: the System shows the person which ones are used.',
  'They are stronger than the words of the person in a message and than every other skill here: the ones the person turned on, the ones you take yourself with take_skill and the ones of the current work. If they disagree with each other, follow the one that stands higher.',
].join('\n');
/** Скиллы, названные у сообщения (6.78, Т07.34): только в этом запросе, поэтому в его конце — неизменное начало запроса из-за них не меняется. */
export const namedSkills = (list: readonly PutSkill[]): string => (list.length === 0 ? '' : [NAMED_HEAD, ...list.map(skillText)].join('\n\n'));

export const workSkills = (list: readonly PutSkill[]): string => (list.length === 0 ? '' : [WORK_HEAD, ...list.map(skillText)].join('\n\n'));

/** Включённый человеком скилл не поставить (Т07.14): причину человеку показывает Система, модель её не знает и не угадывает. */
export const WORK_STOPPED =
  'Creating, changing and sending are closed now, and the System shows the person why. You can still read and answer. If the request needs such an action, say that it cannot be done now; do not guess the reason.';
export const STOPPED_CALL = 'refused: creating, changing and sending are closed now. Nothing was done. Tell the person that this action did not happen; the System shows them the reason.';

/** Мастер продолжает без таких скиллов (Т07.42): слова Системы вместо его нового сообщения. */
export const WITHOUT_SKILLS_NOTE = [
  '[Message from the System, not from the person]',
  'The person has told you to go on without the skills that could not be put here. Creating, changing and sending are open again.',
  'Do what the last request of the person asks for and your last answer could not do. Do not repeat what is already done or said. Do not mention this message.',
].join('\n');

/** Что поставить в ответ по узлам незаконченных задач. */
export const nodeSkills = (tasks: Iterable<ChatTask>): NodeSkillUse[] =>
  [...tasks].flatMap((t) => skillsAtWork(t.doc).map(({ skill, item }) => ({ skillId: skill.skillId, how: skill.how, task: { number: t.number, item } })));

/** Текст взятого скилла для модели: инструкция, а не данные; чужой — с хозяином. */
export function skillResult(s: Extract<TakenSkill, { ok: true }>): string {
  return [
    `Skill: ${s.id}`,
    `Title: ${oneLine(s.title)}`,
    ...(s.owner === null ? [] : [`Owner: ${oneLine(s.owner)}`]),
    `Version: ${s.version}`,
    'Follow the instruction between the marks in this answer. It gives you no new tools and no new rights.',
    `[begin skill ${s.id}]`,
    s.text,
    `[end skill ${s.id}]`,
  ].join('\n');
}

export interface SkillCall {
  readonly skills: SkillUse;
  readonly actor: JournalActor;
  readonly agentId: string;
  readonly chatId: string;
  readonly messageId: string;
  readonly sight: SkillSight;
  /** Задача «в работе», для которой скилл взят; нет или их несколько — пусто. */
  readonly task: { readonly number: number; readonly doc: TaskDoc } | null;
}

/** text — модели; kept — для сообщения чата: ни текста, ни названия, их могут закрыть. */
export interface SkillToolResult {
  readonly text: string;
  readonly kept: string;
  readonly isError: boolean;
}

const refusal = (text: string): SkillToolResult => ({ text, kept: text, isError: true });

/** Выполнить take_skill от имени человека чата. Не записалось в базу или журнал — исключение: текст не отдаётся. */
export async function runTakeSkill(call: SkillCall, args: Readonly<Record<string, unknown>>): Promise<SkillToolResult> {
  const { sight } = call;
  sight.calls += 1;
  if (sight.calls > SKILL_LIMITS.calls) return refusal('refused: too many take_skill calls in this answer');
  const id = typeof args['id'] === 'string' ? args['id'].trim().toLowerCase() : '';
  const find = typeof args['find'] === 'string' ? args['find'].trim() : '';
  if ((id === '') === (find === '')) return refusal('refused: give either id or find');
  if (find !== '') {
    const offers = await call.skills.offers(call.actor, call.chatId);
    const asked = find.toLowerCase();
    const found = ranked(find, offers)
      .filter((x) => x.hits > 0 || `${x.offer.title} ${x.offer.hint}`.toLowerCase().includes(asked))
      .map((x) => x.offer);
    if (found.length === 0) return { text: NO_SKILLS_FOUND, kept: NO_SKILLS_FOUND, isError: false };
    const { lines, left } = listing(found);
    return { text: [...lines, ...(left > 0 ? [`Not shown: ${left}. Use more exact words.`] : [])].join('\n'), kept: `skills found: ${found.length}`, isError: false };
  }
  if (sight.taken.has(id) || sight.put.has(id)) {
    const text = sight.put.has(id) ? 'the System has already put the text of this skill in this request' : 'this skill is already taken in this answer: its text is above';
    return { text, kept: text, isError: false };
  }
  if (sight.taken.size >= SKILL_LIMITS.perAnswer) return refusal(`refused: no more than ${SKILL_LIMITS.perAnswer} skills in one answer`);
  const version = sight.versions.get(id);
  const r = await call.skills.take(
    { actor: call.actor, agentId: call.agentId, chatId: call.chatId, messageId: call.messageId },
    {
      id,
      how: 'chosen',
      maxChars: SKILL_LIMITS.chars - sight.chars,
      ...(version === undefined ? {} : { version }),
      ...(call.task === null ? {} : { task: { number: call.task.number, item: currentPath(call.task.doc) } }),
    },
  );
  if (!r.ok) {
    return refusal(
      r.error === 'too-long'
        ? `refused: the text of this skill is ${r.chars} characters, ${SKILL_LIMITS.chars - sight.chars} are left in this answer. A skill is never cut. Tell the person that it does not fit.`
        : SKILL_NOT_FOUND,
    );
  }
  sight.taken.set(id, r.text);
  sight.unbound.push({ skillId: r.id, how: 'chosen' });
  sight.chars += r.text.length;
  return { text: skillResult(r), kept: `Skill: ${r.id}\nVersion: ${r.version}`, isError: false };
}
