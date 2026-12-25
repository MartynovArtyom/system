// Чей это ответ и отключён ли скилл этим человеком: условия SQL, общие для ответа, списков скиллов и уведомления о правке.
// Отдельным файлом без зависимостей: на нём стоят и чаты, и то, что зовут вещи.

/** На чей вопрос дан ответ m: последнее сообщение человека перед ним. Условие SQL. */
export const ASKED_BY = `(SELECT p."authorId" FROM "chat_message" p WHERE p."chatId" = m."chatId" AND p."role" = 'person' AND p."seq" < m."seq" ORDER BY p."seq" DESC LIMIT 1)`;

/** Скилл не отключён этим человеком в этом чате: условие SQL. */
export const NOT_SKIPPED = (skill: string, chat: string, person: string): string =>
  `NOT EXISTS (SELECT 1 FROM "chat_person_skill" k WHERE k."chatId" = ${chat} AND k."skillId" = ${skill} AND k."personId" = ${person} AND k."off")`;
