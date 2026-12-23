# Разработка

Нужны **Node.js 24.11+**, `npm` и `git`.

```sh
git clone https://github.com/xor777/sprut-agent.git
cd sprut-agent
npm ci
npm run check
```

## Команды `package.json`

| Команда | Назначение |
| --- | --- |
| `npm run check` | Сборка `dist/plugin`, проверка diff комплекта, `biome check .` и все офлайн-тесты |
| `npm run build:plugin` | Пересборка поставляемого комплекта `dist/plugin` (версия берётся из `package.json`) |
| `npm test` | Офлайн-тесты MCP, SDK, Telegram-бота и research-утилит в изолированном `HOME` |
| `npm run test:codex-install` | Проверка установки плагина реальным Codex CLI (без CLI завершается ошибкой) |
| `npm run telegram:pair` | Привязка Telegram `user_id` в `~/.config/sprut-agent/telegram.env` (`0600`) |
| `npm run telegram:bot` | Запуск локального Telegram-бота поверх `codex app-server` и `sprut-agent` |
| `npm run conformance:sim` | Репетиция сценариев соответствия на локальном симуляторе |
| `npm run conformance:live` | Живая проверка `dist/plugin` на настоящем хабе (создаёт и удаляет временные объекты; запускать только с разрешения владельца) |
| `npm run eval:agent` | Бытовые eval-кейсы внешним агентом (`claude` / `codex`) против симулятора |
| `npm run eval:judge-calibrate` | Калибровка модели-судьи на размеченных ответах (`research/eval-judge-labels.mjs`) |
| `npm run research:diff` / `record` / `snapshot` | Утилиты исследования протокола SprutHub (`research/`) |

## Запуск из checkout и устройство `dist/plugin`

Корневой `.mcp.json` запускает собранный `dist/plugin/dist/server.mjs` при старте из корня репозитория. Из любой другой папки передай абсолютный путь:

```sh
node /absolute/path/to/sprut-agent/dist/plugin/dist/server.mjs
```

`dist/plugin` хранится в Git и пересобирается через `npm run build:plugin` (в `worktree` копируй `node_modules` через `cp -cRp`, не через симлинк, чтобы в бандле не было `../../../`). Внутри комплекта три манифеста под разные правила разрешения путей: `.claude-plugin/plugin.json` и `.mcp.json` используют `${CLAUDE_PLUGIN_ROOT}`, а `.codex-plugin/mcp.json` — `./dist/server.mjs` с `cwd: "."`.

## Изоляция тестов

`npm test` и `npm run test:codex-install` автоматически подгружают `test/support/isolated-home.mjs`: подменяют `HOME` временным каталогом, очищают переменные `SPRUTHUB_*` / `SPRUT_AGENT_*` и ограничивают сеть локальными адресами. Один тестовый файл запускай так же (голый `node --test` использует настоящий `HOME`):

```sh
node --import ./test/support/isolated-home.mjs --test test/dashboards.integration.test.mjs
```

## Локальный Telegram-бот

`telegram/bot.mjs` запускает локального Telegram-бота поверх `codex app-server` (`gpt-6.2-sol`, `effort: "medium"`, `service_tier: "priority"`, `ultrafast_mode = true`, `web_search: "live"`) и собранного `dist/plugin/dist/server.mjs`. Новых npm-зависимостей не требует; нужны вход в Codex CLI (`~/.codex/auth.json`) и токен от `@BotFather`.

Настройки лежат в `~/.config/sprut-agent/telegram.env` (или `SPRUT_TELEGRAM_ENV`, `chmod 600`):

```dotenv
TELEGRAM_BOT_TOKEN=<токен от @BotFather>
TELEGRAM_ALLOWED_USER_IDS=<user_id через запятую>
```

Без непустого `TELEGRAM_ALLOWED_USER_IDS` бот не стартует; посторонние пользователи, боты и групповые чаты игнорируются.

```sh
npm run telegram:pair   # привязывает личный чат (повтори для второго владельца)
npm run telegram:bot    # запускает бота в режиме long polling
```

Состояние бота хранится в `TELEGRAM_STATE_DIR` (по умолчанию подкаталог `telegram/` в каталоге состояния `sprut-agent`):
- `codex-home/` (`0700`) — изолированный `CODEX_HOME` с симлинком на `auth.json`, `apps = false`, `read-only` песочница для хоста и гранулярное одобрение только `mcp_tool_call` сервера `sprut-agent` (руководство `skills/spruthub-master/SKILL.md` встраивается напрямую в `developerInstructions`, без регистрации как Codex skill);
- `workspace/` (`0700`) — изолированный рабочий каталог с симлинком `spruthub-references/` на `skills/spruthub-master/references/`;
- `sessions.json` и `offset.json` (`0600`) — постоянный `threadId` на чат и последний `update_id`;
- `remotes.json` (`0600`) — последние 50 пультов и ещё до 50 привязанных к уведомлениям: чат, названия и ссылки на устройства, чтобы старые сообщения работали после перезапуска.

Перед удалением, которое сломает что-то ещё, и перед выходом хаба из Telegram бот присылает вопрос с двумя кнопками; ответить можно и словами («да», «нет»), без ответа за 5 минут ничего не удаляется. Вопрос задаёт сам `sprut-agent` через MCP elicitation (`src/owner-confirmation.mjs`), включает это `SPRUT_CONFIRM_DELETIONS` в `config.toml`, который бот пишет для Codex: в других клиентах подтверждение остаётся разговором.

На просьбу дать управление бот присылает пульт: сообщение с живыми значениями и кнопками (`telegram/remote.mjs`). Модель через инструмент бота `show_remote` (dynamic tool в `codex app-server`) выбирает только устройства и названия, а если просят готовые значения («тёплый», «ночь»), ещё и их (`presets`); вид кнопок решает код по характеристике. На хабе для пульта ничего не создаётся. Нажатие идёт в `sprut-agent` через `mcpServer/tool/call` без хода модели, после него бот перечитывает значения и правит сообщение. Codex даёт такой инструмент только новому треду, поэтому разговор, начатый с прежним описанием инструмента (`REMOTE_TOOL_VERSION`), при первом сообщении один раз начинается заново.

Уведомления из дома бот получает по своему соединению с хабом (`telegram/notifications.mjs` поверх `watch` из `dist/plugin/dist/read.mjs`, поэтому после правки `src/` нужен `npm run build:plugin`): текст узла `notify` с `mode=MESSAGE` уходит каждому разрешённому пользователю без Codex и без хода модели. Собственные сообщения хаба «Добавлен…» и «Удалён…» об устройствах в чат не идут. Пульт, сохранённый через `show_remote` с `on_notification`, приходит вместе со своим текстом. Если бот 10 минут не может достучаться до дома, он пишет об этом сам; сообщения, пришедшие без связи с хабом, теряются.

В личном чате работают `/start`, `/new` (новый тред), `/status` и приём фото до 5 МБ. Офлайн-тест бота:

```sh
node --import ./test/support/isolated-home.mjs --test test/telegram-bot.integration.test.mjs
```

### Постоянная работа на Linux

Боту и собранному серверу хватает файлов выпуска, Node.js и Codex CLI: `npm install` не нужен. Выпуски помечены тегами `vX.Y.Z`.

1. Заведи отдельного пользователя без `sudo`: в его домашнем каталоге лежат доступ к дому, токен бота и вход в Codex.
2. Распакуй выпуск в свой каталог и поставь на него ссылку, чтобы обновление и возврат были переключением ссылки:

   ```sh
   git clone --depth 1 --branch vX.Y.Z https://github.com/xor777/sprut-agent /opt/sprut-agent/releases/vX.Y.Z
   ln -sfn releases/vX.Y.Z /opt/sprut-agent/current
   ```

3. Под этим пользователем создай `connection.env` и `telegram.env` (`chmod 600`) и выполни `codex login --device-auth`.
4. Опиши службу `/etc/systemd/system/sprut-agent-telegram.service`:

   ```ini
   [Unit]
   Description=sprut-agent Telegram bot
   Wants=network-online.target
   After=network-online.target

   [Service]
   User=sprut-agent
   WorkingDirectory=/opt/sprut-agent/current
   ExecStart=/usr/bin/node telegram/bot.mjs
   Restart=always
   RestartSec=10
   NoNewPrivileges=yes
   ProtectSystem=strict
   ProtectHome=yes
   PrivateTmp=yes
   UMask=0077
   # Домашний каталог пользователя службы, здесь вне /home
   ReadWritePaths=/var/lib/sprut-agent

   [Install]
   WantedBy=multi-user.target
   ```

   Путь к `bot.mjs` относительный: по полному пути через ссылку `current` бот не запускается. `codex` должен быть в `PATH` службы, иначе укажи `TELEGRAM_CODEX_BIN` в `telegram.env`.

Одновременно с одним токеном работает только один бот. Журнал изменений у каждого компьютера свой: правку отменяет тот, кто её сделал. При переезде скопируй `automation-changes-*.json` из каталога состояния.

Отдельный экспериментальный голосовой прототип живёт в `voice/` (вне MCP-ядра).

## Логи и ручная проверка хаба

- **Журнал работы:** `work-log.jsonl` (ротация ~1 МБ в `work-log.jsonl.1`) в каталоге состояния (`SPRUT_AGENT_STATE_DIR`, иначе на macOS `~/Library/Application Support/sprut-agent`, на Linux `$XDG_STATE_HOME/sprut-agent` или `~/.local/state/sprut-agent`). Содержимое дома и секреты туда не пишутся.
  ```sh
  jq -Rc 'fromjson? | select(.outcome == "error")' work-log.jsonl
  ```
- **Ручная проверка входа и прошивки:** `node scripts/nightly-check.mjs` (read-only `home_overview`, поддерживает `install` / `uninstall` для macOS `launchd`; детали — в коде скрипта).

## Протокол и прошивка хаба

- Последнюю проверенную прошивку хранит `VERIFIED_FIRMWARE` в `src/tool-state.mjs` — обновлять только после успешного `npm run conformance:live` и датированного наблюдения.
- Датированные наблюдения протокола лежат в [research/protocol/](research/protocol/); исторические черновики — в [research/archive/](research/archive/).
- Правила кода, TDD, ревью и Git — в [AGENTS.md](AGENTS.md); стратегия и текущее состояние — в [PLAN.md](PLAN.md).
