# Сборка: компилируем сервер и собираем интерфейс (apps/web).
FROM node:26-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS build
WORKDIR /app
RUN npm install -g pnpm@10.28.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile
COPY apps/server apps/server
RUN pnpm --filter @system/server build
COPY apps/web apps/web
RUN pnpm --filter @system/web build

# Запуск: только скомпилированный код, без зависимостей сборки.
FROM node:26-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS runtime
# Полный хеш правки, без значения по умолчанию: без него сервер не стартует.
ARG SYSTEM_VERSION
ENV NODE_ENV=production \
    PORT=3000 \
    SYSTEM_VERSION=${SYSTEM_VERSION} \
    SYSTEM_WEB_DIR=/app/web
WORKDIR /app
COPY --from=build /app/apps/server/dist ./dist
COPY --from=build /app/apps/web/dist ./web
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:3000/health || exit 1
CMD ["node", "dist/main.js"]
