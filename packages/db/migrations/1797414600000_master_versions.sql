-- Up Migration
-- Чужой личный скилл закрыт Мастеру (карточка 6.70; Т07.57, Т10.39). Теперь и он читает историю с открытия, как все. Неличные скиллы
-- были ему открыты с рождения: ему записана вся их история, как он её и видел.
INSERT INTO "version_reader" ("thingId", "personId", "since")
SELECT t."id", i."masterUserId", 1 FROM "thing" t CROSS JOIN "installation" i
 WHERE t."kind" = 'skill' AND t."visibility" <> 'personal' AND NOT t."personalOrigin" AND i."masterUserId" IS NOT NULL AND i."masterUserId" <> t."authorId"
ON CONFLICT DO NOTHING;
