-- Up Migration
-- Кто пользуется скиллом (карточка 6.71; Т10.43; договор #459 8070918616): правка скилла ищет его людей по скиллу, а не по человеку.
CREATE INDEX "answer_skill_skill_idx" ON "answer_skill" ("skillId", "takenAt");
CREATE INDEX "person_skill_skill_idx" ON "person_skill" ("skillId");
CREATE INDEX "chat_person_skill_skill_idx" ON "chat_person_skill" ("skillId");
