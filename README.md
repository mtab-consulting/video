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

Появятся две сборки:

- `dist/chrome` — Manifest V3, service worker
- `dist/firefox` — Manifest V3, event page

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

## Проверки

```bash
npm test
```

Команда генерирует короткие ролики, собирает расширение, выполняет проверку типов, модульные тесты, сценарии T01–T10 и T24 в Chromium и lint Firefox-сборки через web-ext.

Локальные страницы поднимает `fixtures/server.ts`.
