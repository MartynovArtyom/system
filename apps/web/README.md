# apps/web

Веб-интерфейс Системы: React, сборка Vite, TypeScript strict. Сервер (`apps/server`) отдаёт собранную статику из `apps/web/dist` (в образе — `/app/web`, переменная `SYSTEM_WEB_DIR`).

- Экраны входа (карточка 1.3): `/install` установщик (Э04), `/login` вход (Э01), `/recover` восстановление доступа Мастера кодом (Э03). Строки — словарь `src/auth/i18n.ts` (EN, UK), цвета — CSS-переменные в `src/auth/auth.css`.
- «/» — страница версии этапа 0 (её отдаёт сервер).
- Сборка: `pnpm --filter @system/web build`.
