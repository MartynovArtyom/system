# Сторож: выкладка в Cloudflare (для браузерного агента Артёма)

Карточка 0.4. Код сторожа — `ops/watcher/src/worker.ts`; в Cloudflare вставляется готовый файл
`ops/watcher/deploy/worker.js` (тот же код без типов, проверяется тестом). Агенты Системы доступа к Cloudflare
не имеют: выкладывает только браузерный агент Артёма по этому тексту. Техлид перед выкладкой даёт
два значения: **ХЕШ_СТОРОЖА** (правка main, из которой брать `worker.js`) и **ХЕШ_СТАРТА** (полный хеш правки
main, с которой сторож начинает; она же первая годная версия).

Правила для агента:
- Ключи (GitHub, Cloudflare) никуда не копировать, кроме поля секрета в Cloudflare: ни в чат, ни в файлы, ни в GitHub.
- Названия кнопок Cloudflare иногда меняются. Если пункта с таким именем нет, найди ближайший по смыслу
  и напиши в отчёте, как он назывался.
- В конце выйти из Cloudflare (шаг 10).

## 0. Проверить оба хеша (до всего остального и при каждой новой версии сторожа)

1. Открыть `https://github.com/MartynovArtyom/system/commit/ХЕШ_СТОРОЖА` (вход под MartynovArtyom).
2. На странице правки GitHub показывает ветку **main** (строка с названием ветки под заголовком правки).
   Если вместо этого написано «This commit does not belong to any branch on this repository…» или ветка не main —
   **остановиться**, ничего в Cloudflare не вставлять и сообщить техлиду, что хеш не из main.
3. То же для `https://github.com/MartynovArtyom/system/commit/ХЕШ_СТАРТА`.
4. Оба хеша — ровно 40 знаков, только цифры и строчные буквы a–f. Иначе — остановиться и сообщить.

## 1. Аккаунт Cloudflare (нужен один раз)

1. Открыть https://dash.cloudflare.com/sign-up, зарегистрироваться на почту Артёма. Пароль сохраняет Артём
   в своём менеджере паролей, агент его не запоминает.
2. Подтвердить почту по ссылке из письма Cloudflare (нужен ящик Артёма).
3. Тариф — бесплатный (Free). Карту не вводить.
4. Желательно включить вход по второму фактору: My Profile → Authentication. Это делает Артём сам.

## 2. Ключ GitHub для сторожа

1. Открыть https://github.com/settings/personal-access-tokens/new (вход под MartynovArtyom).
2. Token name: `system-watcher`. Expiration: 90 days (меняем раз в квартал).
3. Resource owner: `MartynovArtyom`. Repository access: **Only select repositories** → `system`.
4. Repository permissions — ровно эти, остальное не трогать:
   - **Actions: Read-only**
   - **Contents: Read-only**
   - **Issues: Read and write**
   - **Metadata: Read-only** (ставится сам)
5. Generate token. Ключ показывается один раз: держать его открытым до шага 5 и вставить только туда.

## 3. Хранилище KV

1. Cloudflare → **Storage & databases → Workers KV** → **Create instance**.
2. Name: `system-watcher` → **Create**.

## 4. Сам сторож (Worker)

1. **Workers & Pages** → **Create** → **Start with Hello World!** → Worker name: `system-watcher` → **Deploy**.
2. Открыть Worker → **Edit code**.
3. В другой вкладке открыть
   `https://github.com/MartynovArtyom/system/blob/ХЕШ_СТОРОЖА/ops/watcher/deploy/worker.js` → кнопка **Raw**.
   Первая строка файла должна начинаться с `// СОБРАНО из ops/watcher/src/worker.ts`.
4. Выделить весь текст Raw, скопировать, в редакторе Cloudflare заменить им всё содержимое `worker.js`
   (старый текст удалить целиком).
5. **Deploy**.

## 5. Привязки, настройки и секрет

1. Worker → вкладка **Bindings** → **Add binding** → **KV namespace** → Variable name: `STATE`,
   namespace: `system-watcher` → **Add binding**.
2. Worker → **Settings → Variables and Secrets** → **Add**, тип **Text**, по одной:

   | Имя | Значение |
   |---|---|
   | `REPO` | `MartynovArtyom/system` |
   | `START_SHA` | ХЕШ_СТАРТА (40 знаков, строчные) |
   | `CI_CHECKS` | `ci` |

3. Там же **Add**, тип **Secret**: имя `GITHUB_TOKEN`, значение — ключ из шага 2. Закрыть вкладку GitHub с ключом.
4. **Deploy**.

## 6. Запуск раз в 5 минут

Worker → **Settings → Triggers → Cron Triggers** → **Add** → выражение `*/5 * * * *` (время UTC) → **Add/Deploy**.

## 7. Проверка

1. Подождать 6 минут после шага 6.
2. Открыть `https://system-watcher.<поддомен аккаунта>.workers.dev/approved` (адрес виден на странице Worker,
   раздел Domains & Routes). Ответ — одна строка, ровно ХЕШ_СТАРТА.
3. Worker → **Observability / Logs**: в последнем запуске строка вида
   `{"subrequests":…,"approved":"…","errors":[]}`; `errors` пустой.
4. В отчёт техлиду: адрес `https://system-watcher.….workers.dev` (его впишут в настройки сервера), ответ `/approved`,
   строка журнала. Ключ не писать.

## 8. Почта (когда в Cloudflare появится домен Системы)

Без этого шага сторож работает: пишет issue в GitHub и журнал, письма пропускает (в журнале «почта не настроена»).
На бесплатном тарифе Cloudflare шлёт письма только на **проверенные** адреса и только с подключённого домена.

1. Cloudflare → **Email Service** (Email Sending) → подключить домен Системы для отправки (Cloudflare сам
   добавит записи DNS).
2. **Email Routing → Destination addresses** → добавить почту Артёма → Артём жмёт ссылку в письме Cloudflare.
3. Worker → **Bindings** → **Add binding** → **Send email** → Variable name `MAIL`, разрешённый адрес — почта Артёма.
4. **Variables and Secrets** → Text: `MAIL_FROM` = `watcher@<домен>`, `MAIL_TO` = почта Артёма → **Deploy**.

## 9. Адрес сайта (когда заработает туннель, карточка 0.5)

**Variables and Secrets** → Text: `SITE_URL` = `https://<домен Системы>` → **Deploy**. Сторож начнёт читать
`/health` раз в 5 минут.

## 10. Выйти из Cloudflare

Значок профиля справа сверху → **Log out**.

## Позже, только по готовому тексту техлида

- **Ручное одобрение** правки, которую робот сам не сливает (`.github/`, `ops/watcher/`, `ops/server/`):
  Workers KV → `system-watcher` → **KV Pairs** → ключ `manual-approved`. Значение — полные хеши, по одному на строку;
  новый хеш дописывается в конец, старые не удалять. Сторож примет хеш, только если это правка main, которую он уже
  разобрал.
- **Снять тревогу** (после отката негодной правки): там же удалить ключ `alarm`. Пока он есть, годная версия
  не двигается вперёд, и закрытый issue тревоги открывается заново. После негодной правки снятия тревоги мало:
  годная версия сдвинется, только когда в `manual-approved` будет дописан хеш правки main после неё (обычно — правки
  с откатом), который даст техлид.
- **Новая версия сторожа**: шаг 0 и шаги 4.2–4.5 с новым ХЕШ_СТОРОЖА. Настройки и KV сохраняются.
- **Смена ключа GitHub** (раз в квартал): шаг 2, затем шаг 5.3 (то же имя `GITHUB_TOKEN`, новое значение), старый ключ
  удалить в GitHub.

## Что сторож делает и что хранит

- KV `approved` — полный хеш годной версии; его отдаёт `GET /approved` (200, text/plain, no-store; нет — 404).
- KV `state` — курсор, очередь правок main, доверенные деревья `.github/`, просмотренные запуски, «жив ли».
- KV `alarm` — тревога: негодные правки main. Ставит сторож, снимает только человек.
- KV `manual-approved` — ручные одобрения, пишет только Артём.
- KV `foreign-runs` — запуски `pull_request` из изменённых файлов workflow от PR, которые сами меняют `.github/`.
  Не тревога, только если PR в базу main и его правка не добавляет под `.github/` строк со словом `secrets`;
  список читает независимый проверяющий при проверке такого PR. Остальные запуски из чужих файлов — тревога.
- Расход бесплатного тарифа: 288 запусков в сутки (лимит 100 000 запросов), до 47 обращений наружу за запуск
  (лимит 50), обычно одна запись `state` за запуск (лимит KV 1000 записей в сутки).
