// Агенты по просьбе в чате (карточка 3.14; Т05.04, Т11.05). Договор — #227 комментарий 7927789034, принят тимлидом
// целиком (7927799579). Инструмент create_agent: модель вызывает его по просьбе человека; Система выполняет от имени
// человека чата и только с его агентами. Текст результата — данные для модели и основа поля agentsCreated.
import type { Agent, Chats, JournalActor, MessagePart } from '@system/db';
import { BASE_RULES } from './base-rules.js';
import { BASE_TOOL_LINES, PUT_IN_BASE } from './base-tools.js';
import { RECALL_CLOSED } from './closed-recall.js';
import { RUN_CODE, RUN_CODE_LINE } from './code-tool.js';
import { READ_FILE, SEARCH_FILE } from './file-tools.js';
import { TAKE_SKILL, TAKE_SKILL_LINE } from './skill-use.js';
import { TASK } from './task.js';

export const CREATE_AGENT = 'create_agent';

/** Ответ на чужой и несуществующий источник — один и тот же: отказ не раскрывает, что такой агент есть (Т11.05). */
export const AGENT_NOT_FOUND = 'agent not found';
export const ONE_PER_ANSWER = 'only one agent per answer';
export const TOO_MANY_AGENTS = 'too many agents created, try later';
export const CANNOT_CREATE = 'cannot create the agent now';

export const CREATE_AGENT_TOOL = {
  name: CREATE_AGENT,
  description:
    "Create a new agent for the person, when the person asks for it. By default the new agent takes over this agent's instructions and model; set copy_prompt or copy_model to false to start without them, or give prompt to set new instructions. Creates nothing else.",
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Name of the new agent, as the person wants it.' },
      source_agent: {
        type: 'string',
        description: "Id or exact name of one of the person's own agents to take instructions and model from. Default: the agent of this chat.",
      },
      copy_prompt: { type: 'boolean', description: 'Take over the instructions of the source agent. Default true.' },
      copy_model: { type: 'boolean', description: 'Take over the model of the source agent. Default true.' },
      prompt: { type: 'string', description: 'New instructions for the new agent; replaces the ones taken over.' },
    },
    required: ['name'],
    additionalProperties: false,
  },
} as const;

/**
 * Текст места tools сборщика 3.12: что за инструменты даны модели. Наш постоянный текст, не данные людей; с ним
 * harness берёт вариант «с инструментами» (правка 2 к 3.12).
 */
export function toolsText(names: readonly string[]): string {
  const lines: string[] = [];
  if (names.includes('get_record')) lines.push('get_record: fetch one record listed in the memory index by its id.');
  if (names.includes(CREATE_AGENT)) {
    lines.push(
      'create_agent: create a new agent for the person, only when the person asks for it. It acts on behalf of the person and can use only their own agents.',
    );
  }
  if (names.includes(RECALL_CLOSED)) lines.push('recall_closed: read an earlier part of this chat that is closed to some of its readers, by the id in its line, when the question needs it.');
  if (names.includes(READ_FILE)) lines.push('read_file: read a part of an attached text file by its id, when its content is not included in the request.');
  if (names.includes(TASK)) {
    lines.push(
      "task: keep the record of a task the person gave you. The person's last message may be followed by the tasks of this chat: they are kept by the System, always complete, and they tell you where the work stopped. Continue from the current item. Tools that create, change or send something work only while a task is in status working.",
    );
  }
  if (names.includes(TAKE_SKILL)) lines.push(TAKE_SKILL_LINE);
  if (names.includes(SEARCH_FILE)) lines.push('search_file: find an exact phrase in an attached text file by its id.');
  if (names.includes(RUN_CODE)) lines.push(RUN_CODE_LINE);
  // Инструменты базы даются все вместе, правила — сразу за ними (5.10).
  if (names.includes(PUT_IN_BASE)) lines.push(...BASE_TOOL_LINES, BASE_RULES);
  return lines.join('\n');
}

/** Результат удачного создания; первая строка — id и имя (по ним сервер строит agentsCreated). */
export function createdResult(agent: Agent, copied: readonly string[], note: string | null): string {
  const what = copied.length > 0 ? copied.join(', ') : 'nothing';
  return `Created agent: ${agent.id}\nName: ${agent.name}\nCopied: ${what}${note ? `\n${note}` : ''}`;
}

/** Агенты, созданные в ответе: удачные результаты create_agent, без повторов (экран показывает ссылку). */
export function agentsCreatedOf(parts: readonly MessagePart[]): { id: string; name: string }[] {
  const out: { id: string; name: string }[] = [];
  for (const p of parts) {
    if (p.type !== 'tool-result' || p.isError) continue;
    const m = /^Created agent: ([0-9A-Za-z-]{1,64})\nName: ([^\n]*)/.exec(p.parts.map((x) => x.text).join(''));
    if (m && !out.some((a) => a.id === m[1])) out.push({ id: m[1] as string, name: m[2] as string });
  }
  return out;
}

export interface CreateAgentContext {
  readonly store: Chats;
  readonly actor: JournalActor;
  /** Агент чата: источник по умолчанию и отметка «через чат» в журнале. */
  readonly agentId: string;
  /** Где в переписке попросили (3.16): чат и сообщение агента — место записи журнала. */
  readonly place?: { readonly chatId: string; readonly messageId: string };
  /** Предел в час на человека: false — исчерпан. */
  readonly takeLimit: () => boolean;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const bool = (v: unknown, dflt: boolean): boolean => (typeof v === 'boolean' ? v : dflt);

/**
 * Выполнить create_agent от имени человека чата (Т05.04, Т11.05). Источник — только среди его агентов: по id или по
 * точному имени; чужой и несуществующий — AGENT_NOT_FOUND одинаково, без записи в журнал. Ошибки хранилища ключей
 * (заперто) — отказ без подробностей.
 */
export async function runCreateAgent(ctx: CreateAgentContext, args: { readonly [k: string]: unknown }): Promise<{ text: string; isError: boolean }> {
  const name = str(args['name'])?.trim() ?? '';
  if (name === '' || name.length > 200) return { text: 'name is required (1 to 200 characters)', isError: true };
  const own = await ctx.store.listAgents(ctx.actor);
  const wanted = str(args['source_agent'])?.trim();
  const source = wanted === undefined || wanted === '' ? own.find((a) => a.id === ctx.agentId) : own.find((a) => a.id === wanted || a.name === wanted);
  if (!source) return { text: AGENT_NOT_FOUND, isError: true };
  const copyPrompt = bool(args['copy_prompt'], true);
  const copyModel = bool(args['copy_model'], true);
  const given = str(args['prompt']);
  if (!ctx.takeLimit()) return { text: TOO_MANY_AGENTS, isError: true };
  try {
    let prompt: string | null = null;
    const copied: string[] = [];
    if (given !== undefined && given.trim() !== '') prompt = given;
    else if (copyPrompt && source.hasPrompt) {
      const got = await ctx.store.agentPrompt(ctx.actor, source.id);
      if (!got.ok) return { text: AGENT_NOT_FOUND, isError: true };
      prompt = got.value;
      if (prompt !== null) copied.push('prompt');
    }
    // Модель — только если подключение источника ещё есть; иначе новый агент на умолчании.
    let note: string | null = null;
    const withModel = copyModel && source.model !== null && source.connectionId !== null;
    if (copyModel && source.model !== null && source.connectionId === null) note = 'The model was not copied: its connection is gone; the new agent uses the default model.';
    if (withModel) copied.push('model');
    const made = await ctx.store.createAgent(ctx.actor, {
      name,
      prompt,
      ...(withModel ? { connectionId: source.connectionId, model: source.model } : {}),
      viaAgentId: ctx.agentId,
      ...(ctx.place ? { viaPlace: ctx.place } : {}),
      ...(copied.length > 0 ? { sourceAgentId: source.id } : {}),
    });
    if (!made.ok) {
      if (made.error === 'bad-prompt') return { text: 'prompt is too long', isError: true };
      return { text: CANNOT_CREATE, isError: true };
    }
    if (given !== undefined && given.trim() !== '') copied.push('new prompt');
    return { text: createdResult(made.value, copied, note), isError: false };
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code === 'PERSONAL_CLOSED' || code === 'PERSONAL_ABSENT' || code === 'KEYS_UNAVAILABLE') {
      return { text: CANNOT_CREATE, isError: true };
    }
    throw err;
  }
}
