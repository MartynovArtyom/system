-- Up Migration
-- Свойства вещи и предложение категории (карточка 5.14; Т16.32, Т16.41, Т16.43; договор #281 7952026876, решение
-- 7952042671). Только расширение: прежняя версия Системы с этими столбцами работает как раньше.

-- Категория, от которой вещь получила видимость; пусто — видимость своя (названа человеком или по умолчанию).
-- У вещей, помеченных раньше, источник неизвестен и показывается как «своя». Категорию удалили — тоже «своя».
ALTER TABLE "thing" ADD COLUMN "visibilityFrom" uuid NULL REFERENCES "category" ("id") ON DELETE SET NULL;
CREATE INDEX "thing_visibility_from_idx" ON "thing" ("visibilityFrom") WHERE "visibilityFrom" IS NOT NULL;

-- Кто ответил на предложение, если отвечает не тот, для кого работал агент.
ALTER TABLE "agent_proposal" ADD COLUMN "decidedById" uuid NULL REFERENCES "user" ("id") ON DELETE SET NULL;
-- Предложения к одной вещи не от агента: их показывают свойства.
CREATE INDEX "agent_proposal_thing_idx" ON "agent_proposal" ("thingId", "createdAt" DESC) WHERE "source" <> 'agent';
