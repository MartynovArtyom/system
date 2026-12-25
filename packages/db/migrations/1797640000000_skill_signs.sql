-- Up Migration
-- Признаки выполнения скилла (карточка 6.87; Т07.18, Т07.21, Т10.19, Т10.42; договор #519): список целиком, у скилла и у каждой его
-- версии. Вид, значение и предел проверяет сервер (signs.ts). У прежних скиллов и версий признаков не было.
ALTER TABLE "skill" ADD COLUMN "signs" jsonb DEFAULT '[]' NOT NULL CHECK (jsonb_typeof("signs") = 'array');
ALTER TABLE "skill_version" ADD COLUMN "signs" jsonb DEFAULT '[]' NOT NULL CHECK (jsonb_typeof("signs") = 'array');
