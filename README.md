# Universal Video Detector

Локальное расширение для Chrome и Firefox. Оно ищет реальные источники видео на открытой вкладке и сохраняет прямые файлы. Регистрации, лимитов и внешних серверов нет. DRM и ограничения доступа не обходятся.

## Сборка

Нужны Node.js 20+, ffmpeg и ffprobe.

```bash
npm install
npx playwright install chromium
npm run generate:media
npm run build
```

Появятся три сборки:

- `dist/chrome` — Manifest V3, service worker
- `dist/firefox` — Manifest V3, event page
- `dist/helper` — `uvd-companion.mjs`, отдельный процесс для площадочного импорта

## Установка в Chrome

1. Откройте `chrome://extensions`.
2. Включите режим разработчика.
3. Нажмите «Загрузить распакованное расширение».
4. Выберите папку `dist/chrome`.

Откройте страницу с видео, нажмите кнопку расширения и разрешите доступ только к этому сайту. После разрешения можно нажать «Перезагрузить с мониторингом», если ролик успел загрузиться раньше.

## Установка в Firefox

1. Откройте `about:debugging#/runtime/this-firefox`.
2. Нажмите «Загрузить временное дополнение…».
3. Выберите `dist/firefox/manifest.json`.

Проверка пакета:

```bash
npx web-ext lint --source-dir dist/firefox
```

## Импорт с YouTube и VK (выключен по умолчанию)

YouTube и VK отдают плееру фрагменты через MediaSource: готового файла в сети нет. Такие ролики скачивает локальный помощник `uvd-companion`, который вызывает `yt-dlp`. Браузерное расширение не может запускать бинарники само, поэтому helper — отдельный процесс.

```bash
pip install -U yt-dlp        # и ffmpeg из пакетного менеджера ОС
npm run build:helper         # → dist/helper/uvd-companion.mjs
node dist/helper/uvd-companion.mjs
```

Затем в настройках расширения включите «Импорт с YouTube и VK» и нажмите «Проверить helper».

Функция выключена по умолчанию и включается только явным переключателем. Условия YouTube запрещают скачивание иначе, чем кнопкой сайта; вопрос со ст. 1299 ГК РФ и правилами Chrome Web Store / Firefox AMO не решён. Риски и варианты публикации — в [`docs/site-import-legal.md`](docs/site-import-legal.md), протокол helper'а — в [`docs/companion-helper.md`](docs/companion-helper.md).

Вход в аккаунт, cookie браузера, DRM, платный доступ и обход геоблокировки не поддерживаются: такие ролики дают понятную ошибку с причиной.

## Проверки

```bash
npm test
```

Команда генерирует короткие ролики, собирает расширение и helper, выполняет проверку типов, модульные тесты, сценарии T01–T26 в Chromium, сценарии площадочного импорта и lint Firefox-сборки через web-ext.

Локальные страницы поднимает `fixtures/server.ts`. Тесты helper'а подставляют фейковый `yt-dlp` и не ходят в сеть.
