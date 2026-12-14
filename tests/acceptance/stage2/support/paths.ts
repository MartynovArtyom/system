// Адреса этапа 2, на которые идут приёмочные тесты (карточка 2.0, #74).
// Адрес журнала — решение тимлида в #74; адреса сервера журнала и data-testid — предложение тестировщика,
// принятое тимлидом (#74, комментарии 7680251131 и 7680255927).

/** Э87 Журнал (комната раздела «Система»). */
export const SYSTEM_JOURNAL = '/system/journal';
/** Записи журнала на сервере: список; одна запись — `${JOURNAL_API}/<id>`. */
export const JOURNAL_API = '/api/journal';

// Вещи и категории — договор карточки 2.1 (#125, тело и комментарий тимлида 7699443350).
/** Вещи: список и создание; одна вещь — `${THINGS_API}/<id>`, доступ — `${THINGS_API}/<id>/access/<personId>`. */
export const THINGS_API = '/api/things';
/** Категории: список и создание (только Мастер). */
export const CATEGORIES_API = '/api/categories';

// Очередь заданий — договор карточки 2.3 (#126, тело и комментарий тимлида 7699443708).
/** Задания очереди: список (только Мастер). */
export const JOBS_API = '/api/system/jobs';
/** Поставить тестовое задание selftest.count (только Мастер) → 202 { id }. */
export const JOBS_SELFTEST_API = '/api/system/jobs/selftest';

// Резервные копии — договор карточки 2.5 (#130) и экран 2.5э (#131); уточнения — #74, комментарий 7701153246.
/** Э90 «Система → Данные» (блок «Копии»). */
export const SYSTEM_DATA = '/system/data';
/** Место копий, расписание и последняя копия (только Мастер). */
export const BACKUPS_API = '/api/system/backups';
/** Сохранить место копий (PUT). */
export const BACKUPS_TARGET_API = '/api/system/backups/target';
/** «Сделать копию сейчас» (POST) → 202 { jobId }. */
export const BACKUPS_RUN_API = '/api/system/backups/run';

// Код личного — договор карточки 2.4 (#133, тело и комментарий тимлида 7701738744).
/** Состояние личного (GET) и создание кода (POST → 201 { code }). */
export const PERSONAL_KEY_API = '/api/system/personal-key';
/** Ввод кода: POST { code }. */
export const PERSONAL_KEY_OPEN_API = '/api/system/personal-key/open';
/** Пробное шифрование для приёмки: POST → 200 { ok: true } или 423 при закрытом личном. */
export const PERSONAL_KEY_SELFTEST_API = '/api/system/personal-key/selftest';
