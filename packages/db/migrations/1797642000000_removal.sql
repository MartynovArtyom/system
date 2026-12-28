-- Up Migration
-- Список стёртого и снятых прав (карточка 7.11, #652; Т01.23): что действует сейчас с каждым предметом, чтобы подъём базы из копии
-- не вернул стёртое и снятое. Строку пишет триггер той же операцией, что и само действие: прежняя версия Системы о списке не знает,
-- а отметка всё равно ложится. Ни имён, ни текстов, ни секретов здесь нет: у секретов — только «есть» и «сменился».
-- Только расширение.
CREATE TABLE "removal" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Порядок действий с одним предметом: номер берётся, когда строка предмета уже заперта действием. Дыры в номерах обычны.
  "seq" bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  "at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- Таблица предмета или вид, который база сама не видит (noteRemoval).
  "kind" text NOT NULL,
  -- Какой предмет: столбцы его ключа.
  "subject" jsonb NOT NULL CHECK (jsonb_typeof("subject") = 'object'),
  -- Что действует теперь; пусто — предмета или права больше нет.
  "state" jsonb NULL CHECK (jsonb_typeof("state") = 'object'),
  -- Какие секреты сменились этим действием: имена столбцов.
  "changed" text[] NOT NULL DEFAULT '{}',
  -- Сплошной номер в списке: ставится при переносе в базу журнала (removals.ts). Пусто — ещё не перенесена.
  "number" bigint NULL UNIQUE
);
CREATE INDEX "removal_new_idx" ON "removal" ("seq") WHERE "number" IS NULL;

CREATE FUNCTION "removal_refuse"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'список стёртого: % таблицы % запрещено', TG_OP, TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END
$$;
CREATE TRIGGER "removal_keep" BEFORE DELETE ON "removal" FOR EACH ROW EXECUTE FUNCTION "removal_refuse"();
CREATE TRIGGER "removal_keep_all" BEFORE TRUNCATE ON "removal" FOR EACH STATEMENT EXECUTE FUNCTION "removal_refuse"();

-- Поставить таблице запись в список: новая таблица с правами или стираемым содержимым зовёт её своей миграцией (сторож — removals.integration.test.ts).
--   events  — какие действия писать: INSERT, UPDATE, DELETE через OR. INSERT нужен там, где снятое можно дать снова под тем же ключом.
--   keys    — столбцы ключа;
--   states  — столбцы, чьё значение попадает в список: права, признаки, номера и даты, не имена и не тексты;
--   secrets — столбцы, о которых пишется только «есть» и «сменился»;
--   parents — «столбец:таблица»: строка исчезла вместе с этой родительской — отдельно не пишется, родителя запишет его триггер.
-- Функция у каждой таблицы своя: берёт названные столбцы, а не строку целиком. system.removals = off в сеансе запись выключает:
-- так работает применение списка к поднятой базе.
CREATE FUNCTION "removal_watch"("name" text, "events" text, "keys" text[], "states" text[] DEFAULT '{}', "secrets" text[] DEFAULT '{}', "parents" text[] DEFAULT '{}')
RETURNS void LANGUAGE plpgsql AS $watch$
DECLARE
  subject_new text := (SELECT string_agg(format('%L, NEW.%I', c, c), ', ') FROM unnest("keys") c);
  subject_old text := (SELECT string_agg(format('%L, OLD.%I', c, c), ', ') FROM unnest("keys") c);
  moved text := (SELECT string_agg(format('OLD.%I IS DISTINCT FROM NEW.%I', c, c), ' OR ') FROM unnest("keys") c);
  touched text := coalesce((SELECT string_agg(format('OLD.%I IS DISTINCT FROM NEW.%I', c, c), ' OR ') FROM unnest("states" || "secrets") c), 'false');
  state text := coalesce((SELECT string_agg(x, ', ') FROM (
    SELECT format('%L, NEW.%I', c, c) AS x FROM unnest("states") c UNION ALL SELECT format('%L, NEW.%I IS NOT NULL', c, c) FROM unnest("secrets") c) s), '');
  changed text := coalesce((SELECT string_agg(format('CASE WHEN TG_OP = ''INSERT'' OR OLD.%I IS DISTINCT FROM NEW.%I THEN %L END', c, c, c), ', ') FROM unnest("secrets") c), 'NULL');
  orphan text := coalesce((SELECT string_agg(format('(OLD.%I IS NOT NULL AND NOT EXISTS (SELECT 1 FROM %I p WHERE p."id" = OLD.%I))',
    split_part(p, ':', 1), split_part(p, ':', 2), split_part(p, ':', 1)), ' OR ') FROM unnest("parents") p), 'false');
BEGIN
  EXECUTE format($body$
    CREATE FUNCTION %1$I() RETURNS trigger LANGUAGE plpgsql AS $note$
    BEGIN
      IF current_setting('system.removals', true) = 'off' THEN RETURN NULL; END IF;
      IF TG_OP = 'DELETE' THEN
        IF NOT (%8$s) THEN
          INSERT INTO "removal" ("kind", "subject", "state") VALUES (%2$L, jsonb_build_object(%4$s), NULL);
        END IF;
        RETURN NULL;
      END IF;
      IF TG_OP = 'UPDATE' THEN
        IF %5$s THEN
          INSERT INTO "removal" ("kind", "subject", "state") VALUES (%2$L, jsonb_build_object(%4$s), NULL);
        ELSIF NOT (%6$s) THEN
          RETURN NULL;
        END IF;
      END IF;
      INSERT INTO "removal" ("kind", "subject", "state", "changed")
      VALUES (%2$L, jsonb_build_object(%3$s), jsonb_build_object(%7$s), array_remove(ARRAY[%9$s]::text[], NULL));
      RETURN NULL;
    END
    $note$
  $body$, 'removal_note_' || "name", "name", subject_new, subject_old, moved, touched, state, orphan, changed);
  EXECUTE format('CREATE TRIGGER "removal_note" AFTER %s ON %I FOR EACH ROW EXECUTE FUNCTION %I()', "events", "name", 'removal_note_' || "name");
  -- Очистка таблицы целиком построчных триггеров не запускает и прошла бы мимо списка.
  EXECUTE format('CREATE TRIGGER "removal_no_truncate" BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION "removal_refuse"()', "name");
END
$watch$;

-- Вещи: чьи, кому видны, в корзине ли.
SELECT "removal_watch"('thing', 'UPDATE OR DELETE', '{id}', '{authorId,visibility,visibilityFrom,personalOrigin,titleOpen,deletedAt}');
SELECT "removal_watch"('thing_access', 'INSERT OR UPDATE OR DELETE', '{thingId,userId}', '{}', '{}', '{thingId:thing,userId:user}');
SELECT "removal_watch"('thing_category', 'INSERT OR UPDATE OR DELETE', '{thingId,categoryId}', '{}', '{}', '{thingId:thing,categoryId:category}');
SELECT "removal_watch"('agent', 'DELETE', '{id}');
SELECT "removal_watch"('file', 'UPDATE OR DELETE', '{id}', '{state,originAnswer}', '{}', '{id:thing}');
SELECT "removal_watch"('skill', 'DELETE', '{id}', '{}', '{}', '{id:thing}');
SELECT "removal_watch"('skill_version', 'DELETE', '{skillId,number}', '{}', '{}', '{skillId:skill}');
-- Кто с какой версии читает историю и когда потерял скилл.
SELECT "removal_watch"('version_reader', 'INSERT OR UPDATE OR DELETE', '{thingId,personId}', '{since}', '{}', '{thingId:thing,personId:user}');
SELECT "removal_watch"('skill_lost', 'INSERT OR UPDATE OR DELETE', '{skillId,personId,lostAt}', '{since,revision}', '{}', '{skillId:skill,personId:user}');
SELECT "removal_watch"('skill_lost_chat', 'INSERT OR UPDATE OR DELETE', '{skillId,personId,lostAt,chatId}', '{fromSeq}', '{}', '{skillId:skill,personId:user,chatId:chat}');
-- Переписка.
SELECT "removal_watch"('chat', 'UPDATE OR DELETE', '{id}', '{ownerId,personal,openFrom,sharedFrom,hideAnswers}');
SELECT "removal_watch"('chat_earlier_reader', 'INSERT OR UPDATE OR DELETE', '{chatId,userId}', '{openFrom}', '{}', '{chatId:chat,userId:user}');
SELECT "removal_watch"('chat_message', 'DELETE', '{id}', '{}', '{}', '{chatId:chat}');
SELECT "removal_watch"('chat_answer_opened', 'INSERT OR DELETE', '{messageId}', '{}', '{}', '{messageId:chat_message}');
SELECT "removal_watch"('chat_waiting', 'DELETE', '{id}', '{}', '{}', '{chatId:chat,personId:user}');
-- Разделы и роли.
SELECT "removal_watch"('category', 'UPDATE OR DELETE', '{id}', '{visibility,parentId}');
SELECT "removal_watch"('category_grant', 'INSERT OR UPDATE OR DELETE', '{categoryId,userId}', '{canAssign,canCreateSub}', '{}', '{categoryId:category,userId:user}');
SELECT "removal_watch"('role', 'UPDATE OR DELETE', '{id}', '{canCreateCategories,canAssignCategories,canGrantAccess,canCreateSkills,canSetBackupKeep,securityNotices,uploadKinds}');
SELECT "removal_watch"('role_category', 'INSERT OR UPDATE OR DELETE', '{roleId,categoryId}', '{}', '{}', '{roleId:role,categoryId:category}');
SELECT "removal_watch"('role_upload_category', 'INSERT OR UPDATE OR DELETE', '{roleId,categoryId}', '{}', '{}', '{roleId:role,categoryId:category}');
SELECT "removal_watch"('person_role', 'INSERT OR UPDATE OR DELETE', '{userId,roleId}', '{}', '{}', '{userId:user,roleId:role}');
-- Люди и вход.
SELECT "removal_watch"('user', 'UPDATE OR DELETE', '{id}', '{}', '{email}');
SELECT "removal_watch"('installation', 'INSERT OR UPDATE OR DELETE', '{id}', '{masterUserId}');
SELECT "removal_watch"('invitation', 'UPDATE OR DELETE', '{id}', '{usedAt,revokedAt,userId}');
SELECT "removal_watch"('account', 'UPDATE OR DELETE', '{id}', '{userId,providerId}', '{accountId,password}', '{userId:user}');
SELECT "removal_watch"('recovery_code', 'INSERT OR UPDATE OR DELETE', '{userId}', '{}', '{codeHash}', '{userId:user}');
SELECT "removal_watch"('user_totp', 'INSERT OR UPDATE OR DELETE', '{userId}', '{confirmedAt}', '{}', '{userId:user}');
SELECT "removal_watch"('login_settings', 'INSERT OR UPDATE OR DELETE', '{id}', '{totpEnabled}', '{googleClientId,microsoftClientId}');
SELECT "removal_watch"('agent_memory_setting', 'INSERT OR UPDATE OR DELETE', '{personId}', '{personalChats}', '{}', '{personId:user}');
-- Ключи и подключения.
SELECT "removal_watch"('system_secret', 'INSERT OR UPDATE OR DELETE', '{name}', '{}', '{value}');
SELECT "removal_watch"('mail_settings', 'INSERT OR UPDATE OR DELETE', '{id}', '{}', '{host,port,user,from,ca}');
SELECT "removal_watch"('backup_target', 'INSERT OR UPDATE OR DELETE', '{single}', '{kind}', '{endpoint,bucket,prefix,access_key_id}');
SELECT "removal_watch"('backup_keep', 'INSERT OR UPDATE OR DELETE', '{single}', '{days}');
SELECT "removal_watch"('llm_connection', 'UPDATE OR DELETE', '{id}', '{ownerId,limitAmount,limitPeriod}', '{keySealed,baseUrl}', '{ownerId:user}');
SELECT "removal_watch"('llm_share', 'INSERT OR UPDATE OR DELETE', '{connectionId,granteeId}', '{limitAmount,limitPeriod}', '{}', '{connectionId:llm_connection,granteeId:user}');
