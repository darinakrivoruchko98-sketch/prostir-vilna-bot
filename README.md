# Prostir Vilna Bot

Telegram бот для реєстрації на заходи в Простір Вільна.

## Відповідність заходів

ID заходу формується з його назви, дати й часу. Після редагування цих даних
бот не переносить попередні реєстрації та нагадування на новий ID автоматично:
потрібно перевірити їх вручну. Якщо нотатка в розкладі містить інший ID,
запис у цей рядок блокується до перевірки. Стару або неоднозначну кнопку
заходу потрібно обрати повторно з актуальної афіші.
Для рядків у таблиці реєстрацій без року скасування через модуль таблиці
блокується: їх потрібно перевірити вручну, щоб не видалити запис іншого року.

### Ручне переведення з резерву

Щоб вручну перевести учасника 50+ у підтверджені учасники майбутнього заходу,
відредагуйте примітки рядка заходу на аркуші розкладу:

1. У примітці клітинки **E** додайте учасника до секції `Зареєстровано`,
   прибравши його із секції `Резерв`, якщо вона є. Для винятку з вікового
   правила почніть рядок так: `[ВІКОВИЙ ВИНЯТОК] Ім'я Прізвище | телефон`.
2. У примітці клітинки **F** видаліть його зі списку резерву. Не вставляйте
   повний запис із роком народження в примітку E — там достатньо імені й
   телефону.
3. Оновіть значення лічильників у рядку: **D** (вільні місця) `-1`,
   **E** (зареєстровані) `+1`, **F** (резерв) `-1`. Переконайтеся, що для
   учасника є вільне місце.

Після синхронізації розкладу бот надішле учаснику повідомлення про реєстрацію.
Для особистого повідомлення бот має знайти його Telegram ID за телефоном або
мати ID у записі; отримувач має раніше відкрити чат із ботом. Якщо змінити лише
лічильники або не прибрати людину з обох списків резерву, перенесення не буде
однозначним.

## Деплой на Render

Конфігурація [render.yaml](render.yaml) описує вебсервіс із Node.js 20,
командами `npm ci` та `npm start` і перевіркою `/health`. Node.js 20 вже
не отримує оновлень безпеки; заплануйте перехід на підтримувану LTS-версію.

1. Перевипустіть раніше вбудований у код токен бота через BotFather.
   Зберігайте новий токен лише в секретних змінних середовища.
2. У Render підключіть GitHub-репозиторій, створіть Blueprint з `render.yaml`
   і виберіть гілку `main`. Значення секретів вводьте в Render Dashboard,
   а не в репозиторії. Для наявного сервісу перевірте його гілку,
   змінні та налаштування автоматичного деплою.
3. Надайте Google service account доступ редактора до обох таблиць,
   увімкніть Google Sheets API і задайте змінні нижче.
4. Задайте як `WEBHOOK_URL` публічну HTTPS-адресу сервісу без шляху та
   завершального `/`. Бот сам додає `/telegram/webhook`. `WEBHOOK_SECRET`
   має бути випадковим значенням, яке відповідає вимогам Telegram до
   secret token. Якщо під час створення Blueprint адреса ще невідома,
   після створення сервісу виправте `WEBHOOK_URL` у Dashboard і виконайте
   повторний деплой.
5. Перед підтвердженням **Deploy Blueprint** перевірте коміт і результат
   CI: створення Blueprint починає розгортання. Після деплою відкрийте
   `https://<адреса-сервісу>/health`, перевірте логи реєстрації webhook і
   авторизації Google Sheets та надішліть боту тестове повідомлення.

GitHub Actions виконує `npm ci` і `npm test` для `main` та pull request
у `main`. Render із `autoDeployTrigger: checksPass` розгортає наступні
коміти підключеної гілки після успішних CI-перевірок; без перевірок або
за їхньої помилки автоматичний деплой не запускається. Створення Blueprint
і ручні деплої контролюйте окремо в Render. Deploy Hook не використовується.

### Змінні середовища Render

Обов'язкові:

| Змінна | Призначення |
| --- | --- |
| `TOKEN` | Новий токен Telegram-бота; альтернатива — `TELEGRAM_BOT_TOKEN`. |
| `GOOGLE_CREDENTIALS` | JSON ключа service account або його base64-подання. |
| `WEBHOOK_URL` | Публічна HTTPS-адреса Render-сервісу без шляху. |
| `WEBHOOK_SECRET` | Секрет перевірки запитів Telegram webhook. |

У Blueprint значення цих змінних не записані: Render запросить їх під час
створення. Для Google замість `GOOGLE_CREDENTIALS` код також підтримує
`GOOGLE_SERVICE_ACCOUNT_JSON`, `GOOGLE_SERVICE_ACCOUNT_JSON_BASE64`,
`GOOGLE_CREDENTIALS_JSON`, `GOOGLE_APPLICATION_CREDENTIALS_JSON`,
`GCP_SERVICE_ACCOUNT_JSON`, пару `GOOGLE_CLIENT_EMAIL` і
`GOOGLE_PRIVATE_KEY` або `GOOGLE_APPLICATION_CREDENTIALS`. Якщо користуєтеся
альтернативою, відповідно налаштуйте змінні в Render Dashboard.

Для конкретного середовища перевірте `SPREADSHEET_ID`,
`PERSONAL_DATA_SPREADSHEET_ID`, `SCHEDULE_SHEET_NAME`,
`PERSONAL_DATA_SHEET_NAME`, `REGISTRATIONS_SHEET_NAME`,
`SOCIAL_CONSULTATIONS_SHEET_NAME`, `PSYCHOLOGICAL_CONSULTATIONS_SHEET_NAME`,
`GROUP_ID`, `CHAT_ID`, `APPEALS_GROUP_ID`, `ADMIN_IDS`,
`SOCIAL_SPECIALIST_CHAT_ID` і `PSYCHOLOGIST_CHAT_ID`. За потреби також
налаштуйте `BOT_USERNAME`, `BOT_SHORT_DESCRIPTION`, `AI_API_KEY`,
`AI_MODEL`, `AI_API_URL`, `APP_TIME_ZONE` та `KEEP_ALIVE_URL`.
`PORT` і `RENDER_EXTERNAL_URL` надає Render; остання використовується для
keep-alive, але **не замінює** обов'язкову `WEBHOOK_URL` для реєстрації
webhook.

Локальні файли стану в `data/` на файловій системі Render без persistent
disk не переживають гарантовано перезапуск або новий деплой. Залежно від
тарифу можна налаштувати persistent disk і вказати шляхи через
`REMINDERS_STATE_PATH` та `SEEN_USERS_PATH`. Не запускайте одночасно дві
копії бота з одним токеном без узгодженого перемикання webhook.

## Налаштування на Railway

### 1. Змінні середовища (Environment Variables)

В Railway Dashboard додайте наступні змінні:

```
TOKEN=your_telegram_bot_token
GROUP_ID=-1003282996506
CHAT_ID=-1003282996506
SPREADSHEET_ID=1jTTWx_74ua3iMK1nGih7trPeNVQnO59Kp4HQ5TPQgQ8
SCHEDULE_SHEET_NAME=Розклад
PERSONAL_DATA_SPREADSHEET_ID=1hbpFgrCAECIYSLkgYzXUe2OgV_3FxI3NWvEwUxyizQE
PERSONAL_DATA_SHEET_NAME=Зареєстровані
SOCIAL_CONSULTATIONS_SHEET_NAME=Соц
PSYCHOLOGICAL_CONSULTATIONS_SHEET_NAME=Псих
SOCIAL_SPECIALIST_CHAT_ID=-100xxxxxxxxxx
PSYCHOLOGIST_CHAT_ID=-100xxxxxxxxxx
BOT_USERNAME=your_bot_username_without_@
BOT_DISPLAY_NAME=Бот простору Вільна
BOT_DESCRIPTION=🌿 Простір Вільна — місце підтримки, творчості та відновлення у м. Дніпро...
BOT_SHORT_DESCRIPTION=Чат-бот Простору Вільна: анонси, реєстрація та підтримка
AI_API_KEY=sk-...
AI_MODEL=gpt-4o-mini
AI_API_URL=https://api.openai.com/v1/chat/completions
POLLING_CONFLICT_RETRY_MS=15000
EXIT_ON_POLLING_CONFLICT=false
GOOGLE_CLIENT_EMAIL=your-service-account@project-id.iam.gserviceaccount.com
GOOGLE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\\n...\\n-----END PRIVATE KEY-----\\n"
```

**ВАЖЛИВО:** Railway встановлює `PORT`; для webhook окремо задайте
`WEBHOOK_URL` і `WEBHOOK_SECRET`.

Розклад читається з аркуша `Розклад` (або значення `SCHEDULE_SHEET_NAME`) у таблиці `SPREADSHEET_ID`,
а персональні дані записуються в аркуш `Зареєстровані` (або значення `PERSONAL_DATA_SHEET_NAME`) у таблиці `PERSONAL_DATA_SPREADSHEET_ID`.

Для індивідуальних консультацій бот пише записи в аркуші `Соц` та `Псих` (або значення `SOCIAL_CONSULTATIONS_SHEET_NAME` і `PSYCHOLOGICAL_CONSULTATIONS_SHEET_NAME`) у таблиці `PERSONAL_DATA_SPREADSHEET_ID`.
Сповіщення для фахівчинь надсилаються в чати, вказані в `SOCIAL_SPECIALIST_CHAT_ID` та `PSYCHOLOGIST_CHAT_ID`.

ШІ-режим працює, якщо задано `AI_API_KEY`. Якщо ключа немає, бот покаже стандартні кнопки меню без відповіді ШІ.

### 2. Google Service Account (тільки через env)

Для деплою рекомендовано передати ключ через `GOOGLE_CREDENTIALS` або
іншу змінну, описану вище. Код також підтримує локальний файл
`vilna-bot-*.json` і `GOOGLE_APPLICATION_CREDENTIALS`; не додавайте
файли ключів до Git.

### 3. Деплой на Railway

1. Підключіть GitHub репозиторій до Railway
2. Railway автоматично задеплоїть бот після пушу в `main` гілку
3. Після першого деплою:
   - Перейдіть **Settings** → **Networking**
   - Натисніть **Generate Domain**
   - Вкажіть публічну адресу в `WEBHOOK_URL` і задайте `WEBHOOK_SECRET`

### 4. Перевірка

Після деплою перевірте, що все працює:
- Відкрийте `https://your-app-name.up.railway.app/health` - має показати статус
- Перевірте логи на Railway - має бути повідомлення "✅ Webhook встановлено успішно"
- Напишіть боту в Telegram - має відповісти

## Локальна розробка

1. Створіть `.env` файл (можна взяти за основу `.env.example`):
```
TOKEN=your_token
GROUP_ID=-1003282996506
CHAT_ID=-1003282996506
SPREADSHEET_ID=your_spreadsheet_id
SOCIAL_CONSULTATIONS_SHEET_NAME=Соц
PSYCHOLOGICAL_CONSULTATIONS_SHEET_NAME=Псих
SOCIAL_SPECIALIST_CHAT_ID=-100xxxxxxxxxx
PSYCHOLOGIST_CHAT_ID=-100xxxxxxxxxx
BOT_USERNAME=your_bot_username_without_@
BOT_DISPLAY_NAME=Бот простору Вільна
BOT_DESCRIPTION=🌿 Простір Вільна — місце підтримки, творчості та відновлення у м. Дніпро...
BOT_SHORT_DESCRIPTION=Чат-бот Простору Вільна: анонси, реєстрація та підтримка
AI_API_KEY=sk-...
AI_MODEL=gpt-4o-mini
AI_API_URL=https://api.openai.com/v1/chat/completions
POLLING_CONFLICT_RETRY_MS=15000
EXIT_ON_POLLING_CONFLICT=false
GOOGLE_CLIENT_EMAIL=your-service-account@project-id.iam.gserviceaccount.com
GOOGLE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\\n...\\n-----END PRIVATE KEY-----\\n"
```

2. Запустіть:
```bash
npm ci
npm start
```

Для запуску без Telegram webhook потрібна окрема конфігурація; поточний
сервер реєструє webhook і вимагає публічну адресу та секрет.
