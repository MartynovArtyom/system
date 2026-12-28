// Вещи, категории и доступ (карточка 2.1; Т16.24, Т16.25, Т16.31, Т16.34, Т16.38, Т16.39, Т11.03, Т11.20).
// По правилу шва SQL живёт здесь, в packages/db. Каждая операция над вещью принимает действующее лицо, и право
// проверяется здесь, в ядре (Т11.03): «открывает ли человек вещь» решает одно место — условие opens ниже.
import type pg from 'pg';
import {
  isLooser,
  isUploadKind,
  loadAccess,
  loadTree,
  lockAccess,
  strictest,
  type Access,
  type CategoryTree,
} from './access.js';
import { answerRequest, lockOpenRequest } from './access-answer.js';
import { createCategories, type Categories } from './categories.js';
import { isUuid as isUuidText, likePattern, type FieldChange, type Journal, type JournalActor, type JournalRecord } from './journal.js';
import { cleanShareEmail } from './llm-connections.js';
import { searchWords } from './search-words.js';
import { noteLost, skillHolders } from './skill-lost.js';
import { keepVersion } from './skill-versions.js';
import { KeysUnavailableError, openSealedNames, vaultShut, type PersonalKeys } from './personal-key.js';
import { withPersonalSubtypes } from './types.js';
import { forgetReaders, rememberReaders } from './version-readers.js';

export const THING_KINDS = ['record', 'file', 'chat', 'project', 'process', 'skill', 'artifact', 'agent'] as const;
export type ThingKind = (typeof THING_KINDS)[number];

export const THING_VISIBILITIES = ['personal', 'public', 'hidden'] as const;
export type ThingVisibility = (typeof THING_VISIBILITIES)[number];

/** Видимость по умолчанию (договор карточки 2.1). */
export const DEFAULT_VISIBILITY: ThingVisibility = 'hidden';

export const MAX_TITLE = 300;
/** Сколько вещей отдаёт один список (поиск по названию). */
export const MAX_LIST = 200;
/** Сколько своих личных файлов (новые первыми) просматривает поиск по имени: имя расшифровывается (карточка 5.2). */
export const MAX_SEALED_SEARCH = 1000;

export interface Thing {
  readonly id: string;
  readonly kind: ThingKind;
  readonly title: string;
  readonly authorId: string;
  readonly type: string;
  readonly subtype: string | null;
  readonly visibility: ThingVisibility;
  /** Категории вещи, видимые смотрящему (Т16.31). */
  readonly categoryIds: string[];
  readonly createdAt: Date;
}

/** Вещь, которую человек видит только названием (public без доступа; Т11.23, Т16.38). */
export interface ThingTitle {
  readonly id: string;
  readonly kind: ThingKind;
  readonly title: string;
  readonly type: string;
  readonly subtype: string | null;
}

/** Элемент списка: открытая вещь целиком или только название. */
export type ThingListItem = ({ readonly access: true } & Thing) | ({ readonly access: false } & ThingTitle);

export interface NewThing {
  readonly kind: unknown;
  readonly title: unknown;
  readonly visibility?: unknown;
  readonly categoryIds?: unknown;
}

export interface ThingPatch {
  readonly title?: unknown;
  readonly visibility?: unknown;
  readonly categoryIds?: unknown;
}

/** Каким станет действие: категории и видимость до и после, с деревом глазами человека. */
export interface ThingPlan {
  readonly thingId: string | null;
  readonly personalOrigin: boolean;
  /** Категория, давшая видимость (Т16.41); null — видимость своя. */
  readonly visibilityFrom: string | null;
  /** null — вещь создаётся. */
  readonly before: { readonly categoryIds: readonly string[]; readonly visibility: ThingVisibility } | null;
  readonly after: { readonly categoryIds: readonly string[]; readonly visibility: ThingVisibility };
  readonly tree: CategoryTree;
}

/**
 * Действие по предложению агента (карточка 5.10). gate зовётся, когда права проверены, а вещь ещё не тронута: вернул код —
 * вещь остаётся прежней, а записанное самим gate сохраняется (так создаётся предложение). done — после записи вещи, той же
 * транзакцией, до журнала. entry — чем дополнить запись журнала (через кого, где).
 */
export interface ThingStep<E extends string = never> {
  readonly gate?: (client: pg.PoolClient, plan: ThingPlan) => Promise<E | null>;
  readonly done?: (client: pg.PoolClient, thingId: string) => Promise<void>;
  readonly entry?: Partial<Pick<JournalRecord, 'action' | 'via' | 'place' | 'change'>>;
  /** Скилл: правка возвращает текст этой версии (6.3). */
  readonly restoredFrom?: number;
}

/** Те же create и update с шагом: зовут швы предложений (agent-base.ts), свойств и скиллов, наружу пакета не выходит. */
export interface SteppedThings {
  createStep<E extends string>(actor: JournalActor, input: NewThing, marks: SystemMarks, step: ThingStep<E>): Promise<ThingStepResult<Thing, E>>;
  updateStep<E extends string>(actor: JournalActor, id: string, patch: ThingPatch, step: ThingStep<E>): Promise<ThingStepResult<Thing, E>>;
}

/** Что Система ставит сама, не из запроса человека. */
export interface SystemMarks {
  /** «Личное по происхождению» (Т16.24): родилось в личном месте. Из запроса не принимается. */
  readonly personalOrigin?: boolean;
  /** Готовый id (файл: его байты уже лежат под этим id) и тип с подтипом (5.10). */
  readonly id?: string;
  readonly type?: string;
  readonly subtype?: string | null;
}

/**
 * Ошибки. 'not-found' — нет такой вещи ИЛИ человек её не видит: ответ одинаковый (кто не видит, не узнаёт,
 * что вещь есть). 'forbidden' — видит, но менять не может. 'upload-forbidden' — роль не грузит в базу этот вид (Т11.17).
 * 'widens-access' — категория расширила бы круг видящих, а делиться вещью человек не вправе (Т16.32). 'name-taken' — у
 * хозяина уже есть вещь этого вида с таким именем (Т10.28). Остальные — неверный запрос.
 */
export type ThingError =
  | 'bad-kind'
  | 'bad-title'
  | 'bad-visibility'
  | 'bad-category'
  | 'bad-person'
  | 'not-found'
  | 'forbidden'
  | 'upload-forbidden'
  | 'widens-access'
  | 'name-taken';

/** Отказ; suggestion — свободное имя, только с name-taken (Т10.33). */
export interface ThingFailure<E extends string = ThingError> {
  readonly ok: false;
  readonly error: E;
  readonly suggestion?: string;
}

export type ThingResult<T> = { readonly ok: true; readonly value: T } | ThingFailure;

export type ThingStepResult<T, E extends string> = { readonly ok: true; readonly value: T } | ThingFailure<ThingError | E>;

export interface Things extends Categories {
  /**
   * Создать вещь; автор — действующее лицо. Тип ставит Система по виду (Т16.34). Файл и запись — это загрузка в базу: нужно
   * право роли, и Система ставит категории, заданные роли для загруженного (Т11.17, Т11.18). Рождённое в личном месте
   * загрузкой не считается. Пишется в журнал (thing.created).
   */
  create(actor: JournalActor, input: NewThing, marks?: SystemMarks): Promise<ThingResult<Thing>>;
  /** Вещь, если человек её открывает; видит только названием — forbidden; не видит или нет такой — not-found. */
  get(actor: JournalActor, id: string): Promise<ThingResult<Thing>>;
  /** Видимые человеку вещи (открытые целиком, public без доступа — названием); query — часть названия без учёта регистра. */
  list(actor: JournalActor, query?: string): Promise<ThingListItem[]>;
  /**
   * Изменить название, видимость, категории. Не видит — not-found. Название и видимость — автор и Мастер. Категории —
   * ещё и тот, кто вещь открывает и вправе их присваивать (Т16.32); список — из видимых ему, прочие остаются.
   */
  update(actor: JournalActor, id: string, patch: ThingPatch): Promise<ThingResult<Thing>>;
  /**
   * Поделиться вещью с человеком; права — автор и Мастер. Пишется в журнал (thing.access-granted), если доступа не было.
   * Человек просил доступ — это выдача по его запросу (5.5).
   */
  share(actor: JournalActor, id: string, personId: string): Promise<ThingResult<void>>;
  /**
   * Кому выдать доступ — по почте: список людей видит только Мастер. granted — доступ уже есть. Право как у share и
   * проверяется раньше почты: чужому не сказать, есть ли такой человек. Нет такого — unknown-person, себе — self.
   */
  grantee(actor: JournalActor, id: string, email: unknown): Promise<ThingStepResult<{ readonly person: { readonly id: string; readonly email: string }; readonly granted: boolean }, 'bad-email' | 'unknown-person' | 'self'>>;
  /**
   * Забрать доступ: автор и Мастер — любой, роль с правом на категорию — выданный по запросу (Т11.34). Пишется в журнал
   * (thing.access-revoked), если доступ был.
   */
  unshare(actor: JournalActor, id: string, personId: string): Promise<ThingResult<{ readonly offerPersonal: boolean }>>;
  /** Правило «кто открывает» для одной вещи (то же условие, что у get, list и изменений). */
  canOpen(personId: string, thingId: string): Promise<boolean>;
  /**
   * Для других путей загрузки (5.2 и далее): можно ли человеку грузить этот вид в базу и какие категории Система ставит
   * на загруженное.
   */
  uploadRule(personId: string, kind: ThingKind): Promise<{ readonly allowed: boolean; readonly categoryIds: string[] }>;
}

const isUuid = (v: unknown): v is string => typeof v === 'string' && isUuidText(v);

export const isThingKind = (v: unknown): v is ThingKind => typeof v === 'string' && (THING_KINDS as readonly string[]).includes(v);
export const isVisibility = (v: unknown): v is ThingVisibility =>
  typeof v === 'string' && (THING_VISIBILITIES as readonly string[]).includes(v);

/** Тип вещи по её виду (Т16.34: без действий человека). Подтипа на этапе 2 нет: подсказку даёт агент на этапе 3. */
export function typeOfKind(kind: ThingKind): { type: string; subtype: string | null } {
  return { type: kind, subtype: null };
}

/** Название: строка, после обрезки пробелов 1..max знаков; знак NUL PostgreSQL не хранит. */
function cleanText(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t.length >= 1 && t.length <= max && !t.includes('\0') ? t : null;
}

/** Список id категорий: массив UUID без повторов; иначе null. */
export function cleanIds(v: unknown): string[] | null {
  if (!Array.isArray(v) || v.length > 50 || !v.every(isUuid)) return null;
  return [...new Set(v.map((x) => x.toLowerCase()))];
}

/** Личный скилл: закрыт от всех, кого хозяин не назвал сам, — и от Мастера (Т07.57). */
export const isPersonalSkill = (t: { readonly kind: ThingKind; readonly visibility: ThingVisibility }): boolean => t.kind === 'skill' && t.visibility === 'personal';

/**
 * Открывает ли Мастер вещь как Мастер: всё, кроме чужого личного скилла (Т07.57, слова владельца 24.12). Единственное место:
 * доступ к скиллу после срабатывания Системы добавится условием сюда. Проверки Системы человека не имеют и сюда не ходят.
 */
export function masterOpens(t: string, master: string): string {
  return `(${master} AND NOT (${t}."kind" = 'skill' AND ${t}."visibility" = 'personal'))`;
}

/**
 * Правило «кто открывает вещь» (ТЗ рев. 536: Т16.24, Т16.31, Т16.38, Т16.39, Т11.20; уточнение тимлида в #125,
 * комментарий 7699443350) — единственное место. Человек $viewer открывает вещь t, если:
 *   — «личное по происхождению» (флаг Системы): только автор; Мастер и все остальные — нет;
 *   — personal (поставил человек): автор, тот, с кем поделились, Мастер (кроме скилла, Т07.57); роль по категории не действует (Т16.24);
 *   — hidden и public: автор, тот, с кем поделились, тот, чьей роли открыта хотя бы одна категория вещи или
 *     любой её предок по дереву (Т16.31), Мастер ($master = true).
 *   — «публичный» чат без категории, рождённый личным и открытый автором с подтверждением (5.15), — все (Т05.38). Стоит
 *     категория — решает она (Т05.29). Прочие вещи и чаты, которые личными не были, «публичное» открывает только названием (titleVisible).
 *   — системная (агент уведомлений и его чат, 4.1): только сам человек; ни Мастер, ни роли.
 * Участник проекта — с проектами (этап 9); поле projectId пока всегда пусто.
 * Поверх этого (карточка 5.2) для всех, включая автора и Мастера: удалённая вещь не открывается; файл в карантине не
 * открывает никто (Т17.20); файл, который ещё проверяется, открывает только автор (Т17.14).
 */
export function opens(t: string, viewer: string, master: string): string {
  return `(${t}."deletedAt" IS NULL AND ${opensKept(t, viewer, master)})`;
}

/** То же, будто вещь не в корзине: удаление файла не закрывает ответ по нему тому, кто файл открывал (5.25). */
export function opensKept(t: string, viewer: string, master: string): string {
  return `(NOT EXISTS (
    SELECT 1 FROM "file" nr WHERE nr."id" = ${t}."id" AND nr."state" <> 'ready'
      AND (nr."state" = 'quarantined' OR ${t}."authorId" <> ${viewer})
  ) AND (
    ${t}."authorId" = ${viewer}
    OR (NOT ${t}."personalOrigin" AND NOT ${t}."system" AND (
      EXISTS (SELECT 1 FROM "thing_access" a WHERE a."thingId" = ${t}."id" AND a."userId" = ${viewer})
      OR ${masterOpens(t, master)}
      OR (${t}."visibility" = 'public' AND ${t}."kind" = 'chat' AND EXISTS (SELECT 1 FROM "chat" pc WHERE pc."id" = ${t}."id" AND pc."personal")
        AND NOT EXISTS (SELECT 1 FROM "thing_category" pt WHERE pt."thingId" = ${t}."id"))
      OR (${t}."visibility" <> 'personal' AND EXISTS (
        WITH RECURSIVE up(id) AS (
          SELECT tc."categoryId" FROM "thing_category" tc WHERE tc."thingId" = ${t}."id"
          UNION
          SELECT c."parentId" FROM "category" c JOIN up ON c."id" = up.id WHERE c."parentId" IS NOT NULL
        )
        SELECT 1 FROM up
        JOIN "role_category" rc ON rc."categoryId" = up.id
        JOIN "person_role" pr ON pr."roleId" = rc."roleId" AND pr."userId" = ${viewer}
      ))
    ))
  ))`;
}

/**
 * Файл f вещи t, который был личным и открыт через «поделиться» (5.26, Т16.65): ключ байтов и имя остались закрыты ключом автора,
 * а сама вещь — уже нет. Без «поделиться» закрытый ключом автора файл всегда личный по происхождению.
 */
export const sharedPersonal = (t: string, f: string): string => `(NOT ${t}."personalOrigin" AND ${f}."sealedKey" IS NOT NULL)`;

/** Имя личного файла шифротекстом. У открытого через «поделиться» и у отмеченного «публичным» (titleOpen) имя лежит в thing.title. */
export const sealedName = (t: string, f: string): string => `CASE WHEN ${t}."personalOrigin" AND NOT ${t}."titleOpen" THEN ${f}."nameSealed" END`;

/** Мастер ли человек viewer — выражение SQL для opens и readsTranscript. */
export const isMasterSql = (viewer: string): string => `EXISTS (SELECT 1 FROM "installation" im WHERE im."masterUserId" = ${viewer})`;

/**
 * Кто читает переписку чата c (его вещь — t): владелец и тот, кому чат выдан поимённо (5.5, Т11.32); чат, который был
 * личным и открыт автором (5.15, Т05.27), — все, кому он открыт как вещь. Личное по происхождению — только владелец.
 */
export function readsTranscript(c: string, t: string, viewer: string, master: string): string {
  return `(${c}."ownerId" = ${viewer} OR (NOT ${t}."personalOrigin" AND NOT ${t}."system" AND ${t}."deletedAt" IS NULL AND (
    EXISTS (SELECT 1 FROM "thing_access" ra WHERE ra."thingId" = ${t}."id" AND ra."userId" = ${viewer})
    OR (${c}."personal" AND ${opens(t, viewer, master)}))))`;
}

/**
 * С какого сообщения (chat_message."seq") человек читает открытый ему чат (Т05.34–Т05.37): владелец — с начала, остальные — с
 * границы, которую поставил автор, а кто читал чат раньше — со своей прежней. Мастер здесь как все (Т05.35). Всё, что отдаёт
 * переписку не владельцу, обязано её соблюдать: лента, поиск, файлы, запрос к модели и пересказ длинного чата.
 */
export function historyFrom(c: string, viewer: string): string {
  return `(CASE WHEN ${c}."ownerId" = ${viewer} OR ${c}."openFrom" IS NULL THEN 1 ELSE least(${c}."openFrom",
    (SELECT er."openFrom" FROM "chat_earlier_reader" er WHERE er."chatId" = ${c}."id" AND er."userId" = ${viewer})) END)`;
}

/**
 * Готовый файл агента (6.67, Т16.64) стоит под ответом, до которого человек читает переписку. Личный — никогда, и открытый через
 * «поделиться» тоже: в предупреждении названы только человек и Мастер (5.26). Закрыт ли ему сам
 * ответ, здесь не видно: это решает closedToReader, и отдающий файл обязан спросить его.
 */
export function readsAnswerOf(t: string, viewer: string, master: string): string {
  return `(NOT ${t}."personalOrigin" AND EXISTS (
    SELECT 1 FROM "file" af JOIN "chat_message" am ON am."id" = af."answerId" JOIN "chat" ac ON ac."id" = am."chatId" JOIN "thing" act ON act."id" = ac."id"
     WHERE af."id" = ${t}."id" AND af."state" = 'ready' AND af."sealedKey" IS NULL AND am."replacedBy" IS NULL AND act."deletedAt" IS NULL AND ${readsTranscript('ac', 'act', viewer, master)}
       AND am."seq" >= ${historyFrom('ac', viewer)}))`;
}

/**
 * Кто вправе дать доступ к вещи по запросу и забрать его (Т11.34): автор, Мастер и человек, чья роль открывает вещь по
 * категории и вправе присваивать категории, — то же чтение «роли с правом на категорию», что у «делиться» в 5.1
 * (решение #253 7945596812, п. 1). Личное по происхождению и системное не выдаёт никто.
 */
export function grants(t: string, viewer: string, master: string): string {
  return `(NOT ${t}."personalOrigin" AND NOT ${t}."system" AND ${t}."deletedAt" IS NULL AND (
    ${t}."authorId" = ${viewer}
    OR ${masterOpens(t, master)}
    OR (${t}."visibility" <> 'personal' AND EXISTS (
      WITH RECURSIVE up(id) AS (
        SELECT tc."categoryId" FROM "thing_category" tc WHERE tc."thingId" = ${t}."id"
        UNION
        SELECT c."parentId" FROM "category" c JOIN up ON c."id" = up.id WHERE c."parentId" IS NOT NULL
      )
      SELECT 1 FROM up
      JOIN "role_category" rc ON rc."categoryId" = up.id
      JOIN "role" ro ON ro."id" = rc."roleId" AND ro."canAssignCategories"
      JOIN "person_role" pr ON pr."roleId" = rc."roleId" AND pr."userId" = ${viewer}
    ))
  ))`;
}

/**
 * Кто вправе ответить на запрос доступа: тот же, кто даёт доступ (grants), а у личного файла, отмеченного «публичным» без «поделиться», —
 * только автор: ни Мастер, ни роль с правом на категорию (Т11.34, Т16.69).
 */
export const answersRequests = (t: string, viewer: string, master: string): string =>
  `(${grants(t, viewer, master)} OR (${t}."personalOrigin" AND ${t}."titleOpen" AND ${t}."deletedAt" IS NULL AND ${t}."authorId" = ${viewer}))`;

/**
 * Кто не открывает, тот видит вещь только названием, если она public и не личная по происхождению (Т11.23, Т16.38) или личный файл,
 * название которого автор открыл всем (titleOpen, Т16.69):
 * в списке и поиске { id, kind, title, type, subtype, access: false }, по адресу — отказ 403.
 * hidden, чужая personal и личное по происхождению не видны вовсе: в списке их нет, по адресу — как несуществующая.
 * Удалённая вещь и файл не в состоянии ready не видны и названием (карточка 5.2).
 */
export function titleVisible(t: string): string {
  return `(${t}."visibility" = 'public' AND (NOT ${t}."personalOrigin" OR ${t}."titleOpen") AND ${t}."deletedAt" IS NULL
    AND NOT EXISTS (SELECT 1 FROM "file" nr WHERE nr."id" = ${t}."id" AND nr."state" <> 'ready'))`;
}

/** Рождена ли вещь t личной и осталась ли зашифрованной ключом автора: чат (5.15) или файл (5.26). */
export const bornPersonal = (t: string): string =>
  `(EXISTS (SELECT 1 FROM "chat" bc WHERE bc."id" = ${t}."id" AND bc."personal") OR EXISTS (SELECT 1 FROM "file" bf WHERE bf."id" = ${t}."id" AND bf."sealedKey" IS NOT NULL))`;

export interface ThingRow {
  id: string;
  kind: ThingKind;
  title: string;
  authorId: string;
  type: string;
  subtype: string | null;
  visibility: ThingVisibility;
  personalOrigin: boolean;
  /** Личный файл отмечен «публичным» без «поделиться»: открыто только название (5.26, Т16.69). */
  titleOpen: boolean;
  visibilityFrom: string | null;
  createdAt: Date;
  categoryIds: string[] | null;
  open: boolean;
  /** Имя личного файла шифротекстом (карточка 5.2); тогда title — код вида, а не имя. */
  nameSealed: Buffer | null;
  /** Чат и файл, рождённые личными: содержимое и название зашифрованы ключом автора, даже когда они открыты (5.15, 5.26). */
  bornPersonal: boolean;
}

export const THING_COLUMNS = `t."id", t."kind", t."title", t."authorId", t."type", t."subtype", t."visibility", t."personalOrigin", t."titleOpen", t."visibilityFrom", t."createdAt",
  ARRAY(SELECT tc."categoryId"::text FROM "thing_category" tc WHERE tc."thingId" = t."id" ORDER BY tc."categoryId") AS "categoryIds",
  (SELECT ${sealedName('t', 'f')} FROM "file" f WHERE f."id" = t."id") AS "nameSealed",
  ${bornPersonal('t')} AS "bornPersonal"`;

export const toThing = (r: ThingRow, tree: CategoryTree): Thing => ({
  id: r.id,
  kind: r.kind,
  title: r.title,
  authorId: r.authorId,
  type: r.type,
  subtype: r.subtype,
  visibility: r.visibility,
  categoryIds: (r.categoryIds ?? []).filter((id) => tree.visible(id)),
  createdAt: r.createdAt,
});


/** Виды, на которые автор ставит категорию сам, без права присваивать (Т16.49). */
const AUTHOR_ASSIGNS: readonly ThingKind[] = ['skill', 'process', 'artifact'];

/** Какие категории этот человек вправе поставить на вещь: единственное место для правил Т16.32 и Т16.49. */
export function mayAssign(tree: CategoryTree, kind: ThingKind, ownThing: boolean): (categoryId: string) => boolean {
  return ownThing && AUTHOR_ASSIGNS.includes(kind) ? tree.canAssignOwn : tree.canAssign;
}

/**
 * Можно ли присвоить эти категории: нет такой или не видна — bad-category; видна, но права нет — forbidden. Личную
 * категорию (саму или под личной) ставят только на свою вещь: иначе своим «Личным» можно закрыть чужую вещь от коллег.
 */
function assignable(tree: CategoryTree, ids: readonly string[], kind: ThingKind, ownThing: boolean): ThingError | null {
  if (!ids.every((id) => tree.visible(id))) return 'bad-category';
  if (!ids.every(mayAssign(tree, kind, ownThing))) return 'forbidden';
  if (!ownThing && ids.some((id) => tree.effectiveVisibility(id) === 'personal')) return 'forbidden';
  return null;
}

/** Категории, которые Система ставит загруженному людьми этой роли (Т11.18). */
export async function uploadCategories(q: pg.Pool | pg.PoolClient, access: Access): Promise<string[]> {
  if (access.roleId === null) return [];
  const r = await q.query<{ id: string }>('SELECT "categoryId" AS "id" FROM "role_upload_category" WHERE "roleId" = $1 ORDER BY 1', [access.roleId]);
  return r.rows.map((x) => x.id);
}

export interface Placement {
  readonly visibility: ThingVisibility;
  /** Категория, давшая видимость; null — названа человеком или по умолчанию. */
  readonly visibilityFrom: string | null;
  readonly categoryIds: string[];
  readonly tree: CategoryTree;
}

/** Видимость от категорий: самая закрытая (Т16.40) и категория, от которой она взята; ни у одной нет — null. */
export function visibilityOf(tree: CategoryTree, ids: readonly string[]): { readonly visibility: ThingVisibility; readonly from: string } | null {
  const visibility = strictest(ids.map((id) => tree.effectiveVisibility(id)));
  const from = ids.find((id) => tree.effectiveVisibility(id) === visibility);
  return visibility === null || from === undefined ? null : { visibility, from };
}

/** Видимость новой в базе вещи: от категорий, а не дала ни одна — по умолчанию (Т16.40, Т16.41). */
export function placedVisibility(tree: CategoryTree, ids: readonly string[]): Pick<Placement, 'visibility' | 'visibilityFrom'> {
  const given = visibilityOf(tree, ids);
  return { visibility: given?.visibility ?? DEFAULT_VISIBILITY, visibilityFrom: given?.from ?? null };
}

/** Где вещь и кому видна. */
export interface Place {
  readonly categoryIds: readonly string[];
  readonly visibility: ThingVisibility;
  readonly visibilityFrom: string | null;
}

/**
 * Место вещи после смены категорий: видимость она получает в момент попадания в категорию, снятие категории её не меняет
 * (Т16.41). Личное по происхождению видимости от категории не берёт. Чат и файл, рождённые личными, берут только более закрытую:
 * шире их открывает сам автор, а не категория (Т05.27, 5.15; Т16.65, 5.26).
 */
export function moved(tree: CategoryTree, before: Place & { readonly personalOrigin: boolean; readonly bornPersonal: boolean }, now: readonly string[]): Place {
  const added = now.filter((c) => !before.categoryIds.includes(c));
  const found = !before.personalOrigin && added.some((c) => tree.effectiveVisibility(c) !== null) ? visibilityOf(tree, now) : null;
  const given = found !== null && before.bornPersonal && isLooser(before.visibility, found.visibility) ? null : found;
  return { categoryIds: now, visibility: given?.visibility ?? before.visibility, visibilityFrom: given?.from ?? before.visibilityFrom };
}

/** Распоряжается ли человек вещью: автор и Мастер. Личным скиллом — только автор: поделились с Мастером, он читает, как все. */
export const ownsAs = (master: boolean, personId: string, t: { readonly authorId: string; readonly kind: ThingKind; readonly visibility: ThingVisibility }): boolean =>
  t.authorId === personId || (master && !isPersonalSkill(t));

/**
 * Вправе ли человек расширять круг видящих вещь (Т16.32): автор, Мастер и роль с правом присваивать, которой открыта одна
 * из её категорий.
 */
export function mayWiden(access: Access, tree: CategoryTree, thing: Place & { readonly authorId: string; readonly kind: ThingKind }): boolean {
  if (ownsAs(access.master, access.personId, thing)) return true;
  return access.assignCategories && access.roleId !== null && thing.visibility !== 'personal' && tree.rolesOpening(thing.categoryIds).has(access.roleId);
}

/** Открылась ли вещь тем, кому раньше была закрыта, — целиком или названием. */
export function widens(tree: CategoryTree, before: Place, after: Place): boolean {
  const rolesOf = (p: Place): Set<string> => (p.visibility === 'personal' ? new Set() : tree.rolesOpening(p.categoryIds));
  const opened = rolesOf(before);
  return isLooser(before.visibility, after.visibility) || [...rolesOf(after)].some((r) => !opened.has(r));
}

export async function setCategories(q: pg.PoolClient, thingId: string, ids: readonly string[]): Promise<void> {
  await q.query('DELETE FROM "thing_category" WHERE "thingId" = $1', [thingId]);
  if (ids.length > 0) {
    await q.query('INSERT INTO "thing_category" ("thingId", "categoryId") SELECT $1, unnest($2::uuid[])', [thingId, ids]);
  }
}

/**
 * Может ли обычная правка назвать эту видимость. Личному по происхождению можно назвать только «личное»: иное обещало бы лишнее. Чат и файл, рождённые личными,
 * открываются только с подтверждением, а «личное» возвращает им только автор: этим заняты personal-chats.ts (Т05.27) и personal-files.ts (Т16.65).
 */
function mayNameVisibility(t: { readonly personalOrigin: boolean; readonly titleOpen: boolean; readonly bornPersonal: boolean; readonly visibility: ThingVisibility }, named: ThingVisibility): boolean {
  if (t.personalOrigin) return named === 'personal' && !t.titleOpen;
  return !t.bornPersonal || (named !== 'personal' && t.visibility !== 'personal' && (named !== 'public' || t.visibility === 'public'));
}

/**
 * Поделиться вещью с человеком — в транзакции того, кто зовёт, под замком вещи; право уже проверено. Человек просил
 * доступ — это ответ на его запрос (решение #253, п. 3). false — такого человека нет.
 */
export async function giveAccess(
  client: pg.PoolClient,
  journal: Journal,
  actor: JournalActor,
  thing: { readonly id: string; readonly kind: string; readonly title: string },
  personId: string,
): Promise<boolean> {
  if (!isUuid(personId)) return false;
  const who = await client.query<{ email: string }>('SELECT "email" FROM "user" WHERE "id" = $1', [personId]);
  const email = who.rows[0]?.email;
  if (email === undefined) return false;
  const asked = await lockOpenRequest(client, thing.id, personId);
  if (asked !== null) {
    await answerRequest(client, journal, actor, thing, { ...asked, requester: { id: personId, email } }, 'granted');
    return true;
  }
  const r = await client.query('INSERT INTO "thing_access" ("thingId", "userId", "grantedById") VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [thing.id, personId, actor.id]);
  if ((r.rowCount ?? 0) > 0) {
    await journal.record({
      action: 'thing.access-granted',
      person: { id: actor.id, label: actor.email },
      object: { type: 'thing', id: thing.id },
      change: { 'shared-with': { after: email } },
    });
  }
  return true;
}

export const journalNames = (tree: CategoryTree, ids: readonly string[]): string[] => ids.map((id) => tree.journalName(id)).sort();

/** Номер последней правки скилла; ни одной — 0. */
async function skillRevision(q: pg.PoolClient, thingId: string): Promise<number> {
  return (await q.query<{ revision: number }>('SELECT "revision" FROM "skill" WHERE "id" = $1', [thingId])).rows[0]?.revision ?? 0;
}

/** Следующий номер правки скилла; у созданного до 6.1 строки ещё нет. */
export async function bumpSkill(q: pg.PoolClient, thingId: string): Promise<void> {
  await q.query(
    `INSERT INTO "skill" ("id", "text", "revision") VALUES ($1, '', 1)
     ON CONFLICT ("id") DO UPDATE SET "revision" = "skill"."revision" + 1, "updatedAt" = now()`,
    [thingId],
  );
}

/**
 * Куда ложится новая вещь: право роли на загрузку (Т11.17), категории — названные человеком и заданные роли (Т11.18),
 * видимость — названная, иначе от категорий (Т16.40, Т16.41), иначе по умолчанию. Одно место для вещи без байтов
 * (create) и для файла, загруженного прямо в базу (5.6). Зовётся внутри транзакции вставки.
 */
export async function placeThing(
  client: pg.PoolClient,
  actorId: string,
  kind: ThingKind,
  input: { readonly visibility?: unknown; readonly categoryIds?: unknown },
  personalOrigin = false,
): Promise<ThingResult<Placement>> {
  const named = input.visibility;
  if (named !== undefined && !isVisibility(named)) return { ok: false, error: 'bad-visibility' };
  const categoryIds = input.categoryIds === undefined ? [] : cleanIds(input.categoryIds);
  if (categoryIds === null) return { ok: false, error: 'bad-category' };
  await lockAccess(client, 'use');
  const access = await loadAccess(client, actorId);
  const tree = await loadTree(client, access);
  const upload = isUploadKind(kind) && !personalOrigin;
  if (upload && !access.upload.includes(kind)) return { ok: false, error: 'upload-forbidden' };
  if ((kind === 'skill' || kind === 'artifact') && !access.createSkills) return { ok: false, error: 'forbidden' };
  const refused = assignable(tree, categoryIds, kind, true);
  if (refused !== null) return { ok: false, error: refused };
  // Кому видно загруженное, задаёт роль (Т11.18): её категории Система ставит сама, права присваивать для них не нужно.
  const all = [...new Set([...categoryIds, ...(upload ? await uploadCategories(client, access) : [])])];
  const place = named !== undefined ? { visibility: named, visibilityFrom: null } : placedVisibility(tree, personalOrigin ? [] : all);
  return { ok: true, value: { ...place, categoryIds: all, tree } };
}

/** Виды, у которых имя не повторяется в одном месте (Т10.28). Процессы добавит их карточка. */
const UNIQUE_NAMES: readonly ThingKind[] = ['skill'];

/**
 * Имя для сравнения: без регистра и пробелов по краям (Т10.32). Считает код, а не база: её lower() зависит от настройки
 * сервера и кириллицу может не различать.
 */
export const nameKey = (title: string): string => title.trim().normalize('NFC').toLowerCase();

/** Свободное имя рядом с занятым: «Отчёт» → «Отчёт 2»; «Отчёт 2» → «Отчёт 3». */
export function freeName(title: string, taken: ReadonlySet<string>): string {
  const numbered = /^(.*\S)\s+(\d{1,6})$/su.exec(title.trim());
  const base = numbered?.[1] ?? title.trim();
  for (let n = numbered === null ? 2 : Number(numbered[2]) + 1; ; n += 1) {
    const tail = ` ${n}`;
    const name = `${base.slice(0, MAX_TITLE - tail.length).toWellFormed().trimEnd()}${tail}`;
    if (!taken.has(nameKey(name))) return name;
  }
}

/**
 * Занято ли имя в его месте: среди неудалённых вещей этого вида у того же хозяина (Т10.32). Возвращает свободное имя или
 * null, если это свободно. Замок держит место до конца транзакции: два запроса сразу одно имя не займут. Уникального
 * индекса нет: совпадения, которые были до правила, остаются как есть (Т10.33).
 */
async function nameTaken(client: pg.PoolClient, kind: ThingKind, ownerId: string, title: string, exceptId: string | null): Promise<string | null> {
  if (!UNIQUE_NAMES.includes(kind)) return null;
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`thing-name:${kind}:${ownerId}`]);
  const r = await client.query<{ title: string }>(
    'SELECT "title" FROM "thing" WHERE "authorId" = $1 AND "kind" = $2 AND "deletedAt" IS NULL AND ($3::uuid IS NULL OR "id" <> $3)',
    [ownerId, kind, exceptId],
  );
  const taken = new Set(r.rows.map((x) => nameKey(x.title)));
  return taken.has(nameKey(title)) ? freeName(title, taken) : null;
}

/** Открывает ли скилл человек u (Т10.31): тем же правилом, что и всё остальное. */
const READER_OPENS = opens('t', 'u."id"', 'EXISTS (SELECT 1 FROM "installation" i WHERE i."masterUserId" = u."id")');

export function createThings(pool: pg.Pool, journal: Journal, keys?: PersonalKeys): Things & SteppedThings {
  async function inTransaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /** Мастер — тот, кого записал установщик (роли с правами — этап 10). Решает ядро, не тот, кто зовёт шов. */
  async function isMaster(q: pg.Pool | pg.PoolClient, personId: string): Promise<boolean> {
    const r = await q.query<{ masterUserId: string }>('SELECT "masterUserId" FROM "installation"');
    return r.rows[0]?.masterUserId === personId;
  }

  /** Вещь, как её видит человек (системные, 4.1, здесь не отдаются никому): open — открывает целиком; null — не видит вовсе (или нет такой). */
  async function lookup(q: pg.Pool | pg.PoolClient, personId: string, id: string, lock = false): Promise<ThingRow | null> {
    if (!isUuid(id) || !isUuid(personId)) return null;
    const master = await isMaster(q, personId);
    const r = await q.query<ThingRow>(
      `SELECT ${THING_COLUMNS}, ${opens('t', '$2', '$3')} AS "open" FROM "thing" t
       WHERE t."id" = $1 AND NOT t."system" AND (${opens('t', '$2', '$3')} OR ${titleVisible('t')})${lock ? ' FOR UPDATE OF t' : ''}`,
      [id, personId, master],
    );
    return r.rows[0] ?? null;
  }

  /** Права человека и категории его глазами. */
  async function eyes(q: pg.Pool | pg.PoolClient, personId: string): Promise<{ access: Access; tree: CategoryTree }> {
    const access = await loadAccess(q, personId);
    return { access, tree: await loadTree(q, access) };
  }

  /**
   * Найти вещь для изменения: не видит — not-found; видит только названием или открывает, но не автор и не Мастер —
   * forbidden.
   */
  async function editable(q: pg.PoolClient, actor: JournalActor, id: string): Promise<ThingResult<ThingRow>> {
    const row = await lookup(q, actor.id, id, true);
    if (row === null) return { ok: false, error: 'not-found' };
    if (!row.open) return { ok: false, error: 'forbidden' };
    if (!ownsAs(await isMaster(q, actor.id), actor.id, row)) return { ok: false, error: 'forbidden' };
    return { ok: true, value: row };
  }

  const person = (actor: JournalActor) => ({ id: actor.id, label: actor.email });

  /**
   * Имена личных файлов, которые открыл их автор, — вместо кода вида (карточка 5.2); у раскрытых nameSealed снят.
   * Личное по происхождению открывает только автор, поэтому ключ — его. Хранилище заперто или недоступно — вещь
   * отдаётся с кодом вида, без имени.
   */
  async function withNames(viewerId: string, rows: ThingRow[]): Promise<ThingRow[]> {
    const own = rows.filter((r) => r.open !== false && r.nameSealed !== null && r.authorId === viewerId);
    if (own.length === 0) return rows;
    let names: Map<string, string>;
    try {
      names = await openSealedNames(keys, viewerId, own.map((r) => ({ id: r.id, sealed: r.nameSealed as Buffer })));
    } catch (err) {
      if (!vaultShut(err)) throw err;
      return rows;
    }
    const named = rows.map((r) => (names.has(r.id) ? { ...r, title: names.get(r.id) as string, nameSealed: null } : r));
    return withPersonalSubtypes(pool, named, new Set(names.keys()));
  }

  const thingOf = async (viewerId: string, row: ThingRow, tree: CategoryTree): Promise<Thing> => toThing((await withNames(viewerId, [row]))[0] as ThingRow, tree);

  async function createStep<E extends string>(actor: JournalActor, input: NewThing, marks: SystemMarks, step: ThingStep<E>): Promise<ThingStepResult<Thing, E>> {
    if (!isThingKind(input.kind)) return { ok: false, error: 'bad-kind' };
    const title = cleanText(input.title, MAX_TITLE);
    if (title === null) return { ok: false, error: 'bad-title' };
    const kind = input.kind;
    const type = marks.type ?? typeOfKind(kind).type;
    const subtype = marks.subtype ?? null;
    return inTransaction(async (client): Promise<ThingStepResult<Thing, E>> => {
      const personalOrigin = marks.personalOrigin === true;
      const placed = await placeThing(client, actor.id, kind, input, personalOrigin);
      if (!placed.ok) return placed;
      const { visibility, visibilityFrom, categoryIds: all, tree } = placed.value;
      const free = await nameTaken(client, kind, actor.id, title, null);
      if (free !== null) return { ok: false, error: 'name-taken', suggestion: free };
      const stopped = await step.gate?.(client, { thingId: null, personalOrigin, visibilityFrom, before: null, after: { categoryIds: all, visibility }, tree });
      if (stopped != null) return { ok: false, error: stopped };
      const r = await client.query<{ id: string }>(
        `INSERT INTO "thing" ("id", "kind", "title", "authorId", "type", "subtype", "visibility", "personalOrigin", "visibilityFrom")
         VALUES (coalesce($8::uuid, gen_random_uuid()), $1, $2, $3, $4, $5, $6, $7, $9) RETURNING "id"`,
        [kind, title, actor.id, type, subtype, visibility, personalOrigin, marks.id ?? null, visibilityFrom],
      );
      const id = r.rows[0]?.id;
      if (id === undefined) throw new Error('вещь: база не вернула id');
      await setCategories(client, id, all);
      await step.done?.(client, id);
      if (kind === 'skill') await keepVersion(client, journal, actor, id, READER_OPENS, null);
      await journal.record({
        action: 'thing.created',
        person: person(actor),
        object: { type: 'thing', id },
        ...step.entry,
        change: {
          kind: { after: kind },
          title: { after: isPersonalSkill({ kind, visibility }) ? 'set' : title },
          visibility: { after: visibility },
          categories: { after: journalNames(tree, all) },
          ...step.entry?.change,
        },
      });
      const row = await client.query<ThingRow>(`SELECT ${THING_COLUMNS} FROM "thing" t WHERE t."id" = $1`, [id]);
      return { ok: true, value: toThing(row.rows[0] as ThingRow, tree) };
    });
  }

  async function updateStep<E extends string>(actor: JournalActor, id: string, patch: ThingPatch, step: ThingStep<E>): Promise<ThingStepResult<Thing, E>> {
    const title = patch.title === undefined ? undefined : cleanText(patch.title, MAX_TITLE);
    if (title === null) return { ok: false, error: 'bad-title' };
    const visibility = patch.visibility;
    if (visibility !== undefined && !isVisibility(visibility)) return { ok: false, error: 'bad-visibility' };
    const categoryIds = patch.categoryIds === undefined ? undefined : cleanIds(patch.categoryIds);
    if (categoryIds === null) return { ok: false, error: 'bad-category' };
    // Новое имя личного файла и чата, рождённого личным, шифруется до транзакции: заперто — ничего не меняется.
    let nameSealed: Buffer | null = null;
    if (title !== undefined) {
      const now = await lookup(pool, actor.id, id);
      if (now?.open === true && now.bornPersonal) {
        if (!keys) throw new KeysUnavailableError('не подключено');
        nameSealed = Buffer.from(await keys.encryptPersonal(now.authorId, new Uint8Array(Buffer.from(JSON.stringify(title), 'utf8'))));
      }
    }
    return inTransaction(async (client): Promise<ThingStepResult<Thing, E>> => {
      await lockAccess(client, 'use');
      const before = await lookup(client, actor.id, id, true);
      if (before === null) return { ok: false, error: 'not-found' };
      if (!before.open) return { ok: false, error: 'forbidden' };
      const { access, tree } = await eyes(client, actor.id);
      const owner = ownsAs(access.master, actor.id, before);
      if (!owner && (title !== undefined || visibility !== undefined || categoryIds === undefined)) return { ok: false, error: 'forbidden' };
      if (title !== undefined && title !== before.title) {
        // Место — у хозяина вещи, а не у того, кто переименовывает.
        const free = await nameTaken(client, before.kind, before.authorId, title, before.id);
        if (free !== null) return { ok: false, error: 'name-taken', suggestion: free };
      }
      if (visibility !== undefined && visibility !== before.visibility && !mayNameVisibility(before, visibility)) return { ok: false, error: 'forbidden' };
      const change: Record<string, FieldChange> = {};
      const was = before.categoryIds ?? [];
      // Видимость назвал человек — она своя, от какой бы категории ни была прежняя.
      const named = visibility === undefined ? null : { visibility, visibilityFrom: null };
      let next: Place = { categoryIds: was, visibility: before.visibility, visibilityFrom: before.visibilityFrom, ...named };
      let now = was;
      if (categoryIds !== undefined) {
        if (!categoryIds.every((c) => tree.visible(c))) return { ok: false, error: 'bad-category' };
        // Невидимые человеку категории он не снимает: они остаются.
        now = [...new Set([...was.filter((c) => !tree.visible(c)), ...categoryIds])].sort();
        const added = now.filter((c) => !was.includes(c));
        const removed = was.filter((c) => !now.includes(c));
        const refused = assignable(tree, added, before.kind, before.authorId === actor.id);
        if (refused !== null) return { ok: false, error: refused };
        next = { ...moved(tree, { ...before, categoryIds: was }, now), ...named };
        const at = { ...before, categoryIds: was };
        if (!mayWiden(access, tree, at)) {
          if (removed.length > 0) return { ok: false, error: 'forbidden' };
          if (widens(tree, at, next)) return { ok: false, error: 'widens-access' };
        }
        if (added.length > 0 || removed.length > 0) change['categories'] = { before: journalNames(tree, was), after: journalNames(tree, now) };
      }
      // «Личное» скиллу ставит только автор: иначе Мастер закрыл бы чужой скилл и от себя (Т07.57).
      const shut = isPersonalSkill({ kind: before.kind, visibility: next.visibility });
      if (shut && before.authorId !== actor.id && !isPersonalSkill(before)) return { ok: false, error: 'forbidden' };
      const stopped = await step.gate?.(client, {
        thingId: before.id,
        personalOrigin: before.personalOrigin,
        visibilityFrom: next.visibilityFrom,
        before: { categoryIds: was, visibility: before.visibility },
        after: { categoryIds: now, visibility: next.visibility },
        tree,
      });
      if (stopped != null) return { ok: false, error: stopped };
      if (before.kind === 'skill') await rememberReaders(client, before.id, await skillRevision(client, before.id), opens);
      const replaced = change['categories'] !== undefined || next.visibility !== before.visibility;
      const holders = before.kind === 'skill' && replaced ? await skillHolders(client, { thingId: before.id }) : null;
      if (change['categories'] !== undefined) await setCategories(client, before.id, now);
      if (nameSealed !== null && before.kind === 'chat') {
        // Открытый чат назван и в списке вещей; у закрытого название есть только шифротекстом (5.15). В журнале — отметка у обоих (5.40).
        await client.query('UPDATE "chat" SET "titleSealed" = $2 WHERE "id" = $1', [before.id, nameSealed]);
        if (!before.personalOrigin) await client.query('UPDATE "thing" SET "title" = $2 WHERE "id" = $1', [before.id, title]);
        if (before.personalOrigin || title !== before.title) change['title'] = { after: 'replaced' };
      } else if (nameSealed !== null) {
        // Имя личного файла — в базе шифротекстом, в журнале только отметка, что оно сменилось: и пока файл открыт другим (5.40).
        await client.query('UPDATE "file" SET "nameSealed" = $2 WHERE "id" = $1', [before.id, nameSealed]);
        // У открытого через «поделиться» и у отмеченного «публичным» имя видно в списке (5.26).
        if (!before.personalOrigin || before.titleOpen) await client.query('UPDATE "thing" SET "title" = $2 WHERE "id" = $1', [before.id, title]);
        if (before.personalOrigin || title !== before.title) change['title'] = { after: 'replaced' };
      } else if (title !== undefined && title !== before.title) {
        await client.query('UPDATE "thing" SET "title" = $2 WHERE "id" = $1', [before.id, title]);
        // Журнал читает Мастер: имени, которое скилл носит личным, в нём нет.
        change['title'] = { ...(isPersonalSkill(before) ? {} : { before: before.title }), after: shut ? 'replaced' : title };
        // Слова файла — название вместе с текстом (5.6): новое имя находится сразу, прежнее больше не находится.
        await client.query(`UPDATE "file_text" SET "words" = ${searchWords(`$2::text || ' ' || "text"`)} WHERE "id" = $1 AND "words" IS NOT NULL`, [before.id, title]);
        // Имя скилла правят и здесь: номер правки растёт, каким бы адресом его ни сменили (Т09.72).
        if (before.kind === 'skill') await bumpSkill(client, before.id);
      }
      if (next.visibility !== before.visibility || next.visibilityFrom !== before.visibilityFrom) {
        await client.query('UPDATE "thing" SET "visibility" = $2, "visibilityFrom" = $3 WHERE "id" = $1', [before.id, next.visibility, next.visibilityFrom]);
        if (next.visibility !== before.visibility) change['visibility'] = { before: before.visibility, after: next.visibility };
      }
      await step.done?.(client, before.id);
      if (before.kind === 'skill') {
        const version = await keepVersion(client, journal, actor, before.id, READER_OPENS, step.restoredFrom ?? null);
        if (version !== null) change['version'] = { after: version };
        if (step.restoredFrom !== undefined) change['restored-from'] = { after: step.restoredFrom };
        await noteLost(client, holders);
        await forgetReaders(client, opens, before.id);
      }
      if (Object.keys(change).length > 0 || step.entry !== undefined) {
        await journal.record({ action: 'thing.changed', person: person(actor), object: { type: 'thing', id: before.id }, ...step.entry, change: { ...change, ...step.entry?.change } });
      }
      const row = await client.query<ThingRow>(`SELECT ${THING_COLUMNS} FROM "thing" t WHERE t."id" = $1`, [before.id]);
      return { ok: true, value: await thingOf(actor.id, row.rows[0] as ThingRow, tree) };
    });
  }

  return {
    ...createCategories(pool, journal),

    // Скилл без текста не создаётся: у него свой шов (skills.ts, карточка 6.1).
    create: async (actor, input, marks = {}) => (input.kind === 'skill' ? { ok: false, error: 'bad-kind' } : createStep(actor, input, marks, {})),
    createStep,
    async get(actor, id) {
      const row = await lookup(pool, actor.id, id);
      if (row === null) return { ok: false, error: 'not-found' };
      if (!row.open) return { ok: false, error: 'forbidden' };
      return { ok: true, value: await thingOf(actor.id, row, (await eyes(pool, actor.id)).tree) };
    },

    async list(actor, query) {
      if (!isUuid(actor.id)) return [];
      const { access, tree } = await eyes(pool, actor.id);
      const q = (query ?? '').trim();
      const r = await pool.query<ThingRow>(
        `SELECT ${THING_COLUMNS}, ${opens('t', '$1', '$2')} AS "open" FROM "thing" t
         WHERE NOT t."system" AND (${opens('t', '$1', '$2')} OR ${titleVisible('t')}) AND ($3 = '' OR t."title" ILIKE $4)
         ORDER BY t."createdAt" DESC, t."id" LIMIT ${MAX_LIST}`,
        [actor.id, access.master, q, likePattern(q)],
      );
      let rows = q === '' ? await withNames(actor.id, r.rows) : r.rows.filter((x) => x.nameSealed === null);
      if (q !== '') {
        // Имя личного файла база не видит: искать по нему можно только после расшифровки, у себя (карточка 5.2).
        const sealed = await pool.query<ThingRow>(
          `SELECT ${THING_COLUMNS}, true AS "open" FROM "thing" t
           WHERE ${opens('t', '$1', '$2')} AND t."authorId" = $1
             AND t."personalOrigin" AND NOT t."titleOpen" AND EXISTS (SELECT 1 FROM "file" f WHERE f."id" = t."id" AND f."nameSealed" IS NOT NULL)
           ORDER BY t."createdAt" DESC, t."id" LIMIT ${MAX_SEALED_SEARCH}`,
          [actor.id, access.master],
        );
        const needle = q.toLowerCase();
        // Код вида вместо имени совпадением не считается: берутся только раскрытые имена.
        const named = (await withNames(actor.id, sealed.rows)).filter((x) => x.nameSealed === null && x.title.toLowerCase().includes(needle));
        rows = [...rows, ...named]
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || a.id.localeCompare(b.id))
          .slice(0, MAX_LIST);
      }
      return rows.map((row): ThingListItem =>
        row.open
          ? { access: true, ...toThing(row, tree) }
          : { access: false, id: row.id, kind: row.kind, title: row.title, type: row.type, subtype: row.subtype },
      );
    },

    update: (actor, id, patch) => updateStep(actor, id, patch, {}),
    updateStep,
    async share(actor, id, personId) {
      return inTransaction(async (client): Promise<ThingResult<void>> => {
        const found = await editable(client, actor, id);
        if (!found.ok) return found;
        // Личное по происхождению не выдаётся; личный чат и файл открывают с подтверждением (personal-chats.ts, personal-files.ts).
        if (found.value.personalOrigin || (found.value.bornPersonal && found.value.visibility === 'personal')) return { ok: false, error: 'forbidden' };
        if (!(await giveAccess(client, journal, actor, found.value, personId))) return { ok: false, error: 'bad-person' };
        return { ok: true, value: undefined };
      });
    },

    async grantee(actor, id, emailInput) {
      return inTransaction(async (client) => {
        const found = await editable(client, actor, id);
        if (!found.ok) return found;
        const email = cleanShareEmail(emailInput);
        if (email === null) return { ok: false, error: 'bad-email' } as const;
        const r = await client.query<{ id: string; email: string; granted: boolean }>(
          `SELECT u."id", u."email", EXISTS (SELECT 1 FROM "thing_access" a WHERE a."thingId" = $2 AND a."userId" = u."id") AS "granted"
             FROM "user" u WHERE lower(u."email") = lower($1)`,
          [email, found.value.id],
        );
        const who = r.rows[0];
        if (who === undefined) return { ok: false, error: 'unknown-person' } as const;
        if (who.id === actor.id) return { ok: false, error: 'self' } as const;
        return { ok: true, value: { person: { id: who.id, email: who.email }, granted: who.granted } } as const;
      });
    },

    async unshare(actor, id, personId) {
      return inTransaction(async (client): Promise<ThingResult<{ offerPersonal: boolean }>> => {
        await lockAccess(client, 'use');
        const row = await lookup(client, actor.id, id, true);
        if (row === null) return { ok: false, error: 'not-found' };
        const master = await isMaster(client, actor.id);
        const owner = ownsAs(master, actor.id, row);
        if (!owner) {
          const may = await client.query<{ grants: boolean }>(`SELECT ${grants('t', '$2', '$3')} AS "grants" FROM "thing" t WHERE t."id" = $1`, [row.id, actor.id, master]);
          if (may.rows[0]?.grants !== true) return { ok: false, error: 'forbidden' };
        }
        if (!isUuid(personId)) return { ok: false, error: 'bad-person' };
        const given = await client.query<{ requestId: string | null }>('SELECT "requestId" FROM "thing_access" WHERE "thingId" = $1 AND "userId" = $2 FOR UPDATE', [
          row.id,
          personId,
        ]);
        const access = given.rows[0];
        if (access === undefined) return { ok: true, value: { offerPersonal: false } };
        // Роль забирает только выданное по запросу (Т11.34); чем поделился автор, забирают он и Мастер.
        if (!owner && access.requestId === null) return { ok: false, error: 'forbidden' };
        const holders = row.kind === 'skill' ? await skillHolders(client, { thingId: row.id, personId }) : null;
        const r = await client.query<{ email: string }>(
          `DELETE FROM "thing_access" a USING "user" u
           WHERE a."thingId" = $1 AND a."userId" = $2 AND u."id" = a."userId" RETURNING u."email"`,
          [row.id, personId],
        );
        const email = r.rows[0]?.email;
        if (email !== undefined) {
          await journal.record({
            action: 'thing.access-revoked',
            person: person(actor),
            object: { type: 'thing', id: row.id },
            change: { 'shared-with': { before: email }, ...(access.requestId === null ? {} : { request: { before: access.requestId } }) },
          });
          await noteLost(client, holders);
          await forgetReaders(client, opens, row.id);
        }
        // Забрали у последнего: чат или файл сам личным не становится, автору предлагают вернуть «личное» (Т05.31). «Публичный» чат открыт и без доступов, а у «публичного» файла всем видно только название (5.26).
        const last = row.bornPersonal && row.authorId === actor.id && (row.visibility === 'hidden' || (row.kind === 'file' && row.visibility === 'public'));
        const left = last && (await client.query('SELECT 1 FROM "thing_access" WHERE "thingId" = $1 LIMIT 1', [row.id])).rows.length > 0;
        return { ok: true, value: { offerPersonal: last && !left } };
      });
    },

    async canOpen(personId, thingId) {
      return (await lookup(pool, personId, thingId))?.open === true;
    },

    async uploadRule(personId, kind) {
      if (!isUuid(personId)) return { allowed: false, categoryIds: [] };
      const access = await loadAccess(pool, personId);
      if (!isUploadKind(kind) || !access.upload.includes(kind)) return { allowed: false, categoryIds: [] };
      return { allowed: true, categoryIds: await uploadCategories(pool, access) };
    },
  };
}
