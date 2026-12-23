// Адреса этапа 3, на которые идут приёмочные тесты (карточка 3.0, #182). Договоры: подключения — #184, 7904653327
// (+ поле store, 7904795878); сервер чата — #186, 7904831906 (принят в 7904836603); вкладка «Модели» — #185, 7904791672.
// Адрес экрана чата — #187, 7905121806 (подтверждён в 7905133988).

/** Подключения к моделям своего человека: список (GET) и добавление (POST); одно — `${LLM_CONNECTIONS_API}/<id>`. */
export const LLM_CONNECTIONS_API = '/api/me/llm-connections';
/** Модели поставщика у подключения (GET → { models: [{ id, name }] }). */
export const llmModelsApi = (id: string): string => `${LLM_CONNECTIONS_API}/${id}/models`;
/** Проверка ключа у поставщика (POST → 200 { ok: true } или 502 { error: причина }). */
export const llmCheckApi = (id: string): string => `${LLM_CONNECTIONS_API}/${id}/check`;
/** Модель по умолчанию у подключения (PUT { model }). */
export const llmDefaultModelApi = (id: string): string => `${LLM_CONNECTIONS_API}/${id}/default-model`;
/** Роль подключения: основная или вторая (PUT { role: 'main' | 'secondary' | null } → 200 { store, connections }; карточка 3.6, #194, 7908541601). */
export const llmRoleApi = (id: string): string => `${LLM_CONNECTIONS_API}/${id}/role`;
/** Э95, вкладка «Модели» (карточка 3.3, #185, 7904791672). */
export const SETTINGS_MODELS = '/cabinet/settings/models';

/** Чаты своего человека: список (GET) и создание (POST → { id }); один — `${CHATS_API}/<id>`. */
export const CHATS_API = '/api/chats';
/** Сообщения чата: чтение страницами, от новых к старым (GET ?before=&limit= → { messages, nextBefore }) и отправка (POST { text } → 202). */
export const chatMessagesApi = (id: string): string => `${CHATS_API}/${id}/messages`;
/** Что нового в сообщении после позиции after (короткий запрос с ожиданием до 20 с; позиция непрозрачна). */
export const messageUpdatesApi = (chatId: string, messageId: string, after: number): string =>
  `${CHATS_API}/${chatId}/messages/${messageId}/updates?after=${after}`;
/** Задачи чата: открытые целиком, готовые списком (6.45). */
export const chatTasksApi = (chatId: string): string => `${CHATS_API}/${chatId}/tasks`;
/** Одна задача чата по номеру: чтение и правка человеком (GET, PATCH; 6.45). */
export const chatTaskApi = (chatId: string, number: number): string => `${CHATS_API}/${chatId}/tasks/${number}`;
/** «Стоп» идущего ответа (POST). */
export const chatStopApi = (id: string): string => `${CHATS_API}/${id}/stop`;

/** Э24: экран чата в компе. */
export const chatPage = (id: string): string => `/cabinet/comp/chats/${id}`;
/** Модель чата: смена (PUT { connectionId, model } → 200 { chat }) и возврат к умолчанию (DELETE → 200 { chat }); карточка 3.7, #204, 7913431269. */
export const chatModelApi = (id: string): string => `${CHATS_API}/${id}/model`;
/** Лимит расхода на подключение: PUT { amount, period? } и DELETE → 200 { store, connections } (карточка 3.9, #214, 7919982824). */
export const llmLimitApi = (id: string): string => `${LLM_CONNECTIONS_API}/${id}/limit`;
/** Таблица цен моделей: GET всем, кто вошёл; PUT строки и DELETE { provider, model } — только с правом «Система» (3.9). */
export const LLM_PRICES_API = '/api/llm-prices';

/** Вкладка «Цены моделей» экрана Э84 «Сервисы» (3.20, #217, 7923476060). */
export const SYSTEM_SERVICES_PRICES = '/system/services/prices';

/** Выдачи своего подключения другим людям (3.10, #220, 7926529460). */
export const llmSharesApi = (id: string): string => `${LLM_CONNECTIONS_API}/${id}/shares`;

/** Выдача одному человеку: DELETE забирает право. */
export const llmShareApi = (id: string, personId: string): string => `${llmSharesApi(id)}/${personId}`;

/** Лимит человеку на выданном подключении: PUT ставит, DELETE снимает. */
export const llmShareLimitApi = (id: string, personId: string): string => `${llmShareApi(id, personId)}/limit`;

/** Агенты своего человека: список (GET) и создание (POST { name, prompt?, connectionId?, model? } → 201 { agent });
 *  один — agentApi (GET с текстом подсказки, PATCH { name?, prompt? }); 3.14, #227, 7927789034. */
export const AGENTS_API = '/api/agents';
export const agentApi = (id: string): string => `${AGENTS_API}/${id}`;
/** Модель агента: PUT { connectionId, model } → 200 { agent }, DELETE — возврат к умолчанию (3.14). */
export const agentModelApi = (id: string): string => `${agentApi(id)}/model`;

/** Страница агента в «Комп» (экран 3.23, #238, метки 7938002822; решение тимлида 7938010821). */
export const agentPage = (id: string): string => `/cabinet/comp/agents/${id}`;

/** Уведомления своего человека (4.1, #245, договор 7944319771): список (GET ?kind=&unread=1&limit=&cursor=). */
export const NOTIFICATIONS_API = '/api/notifications';
/** Непрочитанные: GET → { answers, system }. */
export const NOTIFICATION_COUNTERS_API = `${NOTIFICATIONS_API}/counters`;
/** Отметить всё прочитанным: POST { kind? } → { counters }. */
export const NOTIFICATIONS_READ_ALL_API = `${NOTIFICATIONS_API}/read-all`;
/** Отметить одно (и более ранние в том же чате): POST → { counters }. */
export const notificationReadApi = (id: string): string => `${NOTIFICATIONS_API}/${id}/read`;
/** Чат прочитан до сообщения или до последнего: PUT { messageId? } → { unread, counters } (4.1). */
export const chatReadApi = (id: string): string => `${CHATS_API}/${id}/read`;
