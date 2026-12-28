# Сборка: компилируем шов к базе, почту (SMTP-клиент, карточка 1.4), разбор разметки (6.49) и сервер, собираем рабочие зависимости сервера и интерфейс (apps/web).
FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS build
WORKDIR /app
RUN npm install -g pnpm@10.28.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/server/package.json apps/server/
COPY packages/db/package.json packages/db/
COPY packages/mail/package.json packages/mail/
COPY packages/markup/package.json packages/markup/
COPY packages/models/package.json packages/models/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile
COPY packages/db packages/db
COPY packages/mail packages/mail
COPY packages/markup packages/markup
COPY packages/models packages/models
COPY apps/server apps/server
COPY apps/web apps/web
RUN pnpm --filter @system/db build && pnpm --filter @system/mail build && pnpm --filter @system/markup build && pnpm --filter @system/models build && pnpm --filter @system/server build && pnpm --filter @system/web build
# Сервер с одними рабочими зависимостями (pg, node-pg-migrate, @system/db с миграциями, @system/mail), без dev и исходников.
RUN pnpm --filter @system/server deploy --legacy --prod /out

# Стартовые сигнатуры ClamAV (карточка 5.8): официальный образ с базами main и daily; дальше Система обновляет их сама.
FROM clamav/clamav:1.4@sha256:e52e6f2993b54546561fc1f574e5ceba98c05f1b09fc74471f54297cabb3f89b AS signatures

# Запуск: только скомпилированный код и рабочие зависимости.
FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS runtime
# Полный хеш правки, без значения по умолчанию: без него сервер не стартует.
ARG SYSTEM_VERSION
ENV NODE_ENV=production \
    PORT=3000 \
    SYSTEM_VERSION=${SYSTEM_VERSION} \
    SYSTEM_WEB_DIR=/app/web
WORKDIR /app
COPY --from=build /out/package.json ./package.json
COPY --from=build /out/dist ./dist
COPY --from=build /out/node_modules ./node_modules
# Собранный интерфейс (экраны входа): только статика, без исходников и зависимостей сборки.
COPY --from=build /app/apps/web/dist ./web
# Резервные копии (карточка 2.5): pg_dump и pg_restore той же основной версии, что база (postgres:17 в compose);
# папка копий места server — том backups; команда подъёма из копии: restore --from <имя | путь> [--force].
# Проверка загруженного (карточка 5.8): clamscan и sigtool — разовый запуск на проверку, freshclam — сигнатуры раз в сутки;
# постоянного сервиса clamd нет.
COPY --from=signatures --chown=node:node /var/lib/clamav/main.cvd /var/lib/clamav/daily.cvd ./scan-base/
RUN apk add --no-cache postgresql17-client clamav-scanner freshclam \
 && mkdir -p /var/lib/system/backups && chown node:node /var/lib/system/backups \
 && printf '#!/bin/sh\nexec node /app/dist/restore.js "$@"\n' > /usr/local/bin/restore && chmod 755 /usr/local/bin/restore
USER node
EXPOSE 3000
# Готов — когда база доступна и миграции применены (/health отвечает 200 только тогда); миграции идут до приёма запросов.
HEALTHCHECK --interval=30s --timeout=3s --start-period=60s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:3000/health || exit 1
CMD ["node", "dist/main.js"]
