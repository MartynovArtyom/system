// Все инструменты, которые Система даёт агенту в чате, по именам. Нужен там, где инструмент называет человек: признак выполнения
// «вызван инструмент» (карточка 6.87, Т07.21). Какие из них уйдут в запрос, решает chats.ts; новый инструмент дописывается и сюда,
// за этим следит chats.test.ts.
import { CREATE_AGENT } from './agents.js';
import { BASE_TOOLS } from './base-tools.js';
import { RECALL_CLOSED } from './closed-recall.js';
import { RUN_CODE } from './code-tool.js';
import { READ_FILE, SEARCH_FILE } from './file-tools.js';
import { GET_RECORD } from './memory.js';
import { TAKE_SKILL } from './skill-use.js';
import { TASK } from './task.js';

export const AGENT_TOOLS: readonly string[] = [GET_RECORD, CREATE_AGENT, READ_FILE, SEARCH_FILE, RECALL_CLOSED, RUN_CODE, TASK, ...BASE_TOOLS.map((t) => t.name), TAKE_SKILL];
