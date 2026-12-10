import { createServer, type Server } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { chromium } from 'playwright';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server';

/**
 * E2E площадочного импорта: настоящий Chromium, расширение из dist, фейковый
 * helper на loopback. Страницы youtube.com и vk.com подменяются локальным HTML
 * через маршрутизацию Playwright, поэтому адрес вкладки остаётся настоящим —
 * так проверяется реальное распознавание ссылки, а не подставленное значение.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

let fixtures: FixtureServer;
let context: BrowserContext;
let extensionId = '';
let helper: Server;
let helperPort = 0;
let helperAvailable = true;
let lastChoice = '';
let lastProbeSite = '';
const jobFile = Buffer.from('fake-media-bytes-for-e2e');

const watchHtml = `<!doctype html><html lang="ru"><head><title>Ролик на площадке</title></head>
<body><video class="html5-main-video" controls></video><p id="hint">Плеер держит ролик в памяти.</p></body></html>`;

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  fixtures = await startFixtureServer(0);
  helper = await startFakeHelper();
  const extensionDir = prepareExtension();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uvd-site-'));
  const downloadDir = path.join(userDataDir, 'downloads');
  fs.mkdirSync(downloadDir, { recursive: true });
  const profile = path.join(userDataDir, 'Default');
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, 'Preferences'), JSON.stringify({
    download: { default_directory: downloadDir, prompt_for_download: false, directory_upgrade: true },
  }));
  context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    acceptDownloads: true,
    downloadsPath: downloadDir,
    args: [
      `--disable-extensions-except=${extensionDir}`,
      `--load-extension=${extensionDir}`,
      '--disable-features=DisableLoadExtensionCommandLineSwitch',
      '--no-first-run',
      '--disable-default-apps',
      '--disable-sync',
    ],
  });
  await context.route('https://www.youtube.com/**', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: watchHtml }));
  await context.route('https://vk.com/**', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: watchHtml }));
  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 20_000 });
  extensionId = new URL(worker.url()).host;
});

test.afterAll(async () => {
  await context?.close();
  await fixtures?.close();
  await new Promise<void>((resolve) => helper?.close(() => resolve()));
});

test.afterEach(async () => {
  for (const page of context.pages()) {
    if (page.url().startsWith('http') || page.url().startsWith('chrome-extension://')) await page.close().catch(() => undefined);
  }
  helperAvailable = true;
});

function startFakeHelper(): Promise<Server> {
  const server = createServer(async (req, res) => {
    const origin = req.headers.origin;
    const send = (status: number, body: unknown): void => {
      const text = JSON.stringify(body);
      res.writeHead(status, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(text),
        'access-control-allow-origin': origin ?? '*',
      });
      res.end(text);
    };
    if (!helperAvailable) {
      // Обрыв соединения — так выглядит выключенный helper для расширения.
      req.socket.destroy();
      return;
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/v1/health') {
      send(200, {
        ok: true,
        version: '0.1.0',
        protocolVersion: 1,
        ytdlp: { ok: true, version: '2026.11.23', path: 'yt-dlp' },
        ffmpeg: { ok: true, path: 'ffmpeg' },
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/probe') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      lastProbeSite = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { site?: string }).site ?? '';
      send(200, {
        title: 'Тестовый ролик с площадки',
        durationSec: 42,
        uploader: 'Тестовый автор',
        formats: [
          { id: 'url1080', ext: 'mp4', height: 1080 },
          { id: 'url720', ext: 'mp4', height: 720 },
          { id: 'url360', ext: 'mp4', height: 360 },
          { id: 'audio', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2' },
        ],
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/jobs') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      lastChoice = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { choice?: string }).choice ?? '';
      send(202, { id: 'job_e2e', state: 'queued', site: 'youtube' });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/jobs/job_e2e') {
      send(200, {
        id: 'job_e2e',
        state: 'done',
        filename: 'Тестовый ролик.mp4',
        size: jobFile.byteLength,
        fileUrl: '/v1/jobs/job_e2e/file',
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/jobs/job_e2e/file') {
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': jobFile.byteLength,
        'content-disposition': "attachment; filename*=UTF-8''test.mp4",
        'access-control-allow-origin': origin ?? '*',
      });
      res.end(jobFile);
      return;
    }
    send(404, { error: { code: 'not-found' } });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      helperPort = typeof address === 'object' && address ? address.port : 0;
      resolve(server);
    });
  });
}

function prepareExtension(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uvd-site-ext-'));
  fs.cpSync(path.join(root, 'dist/chrome'), dir, { recursive: true });
  const manifestPath = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { host_permissions?: string[] };
  // Диалог optional permission рисуется вне страницы и тест его не подтверждает,
  // поэтому loopback и площадки выданы при установке — как в p0.spec.ts.
  manifest.host_permissions = [
    `${new URL(fixtures.baseUrl).origin}/*`,
    'https://www.youtube.com/*',
    'https://vk.com/*',
    'http://127.0.0.1/*',
    'http://localhost/*',
  ];
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return dir;
}

async function openPopup(): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.waitForSelector('[data-testid="status"]');
  return page;
}

/** Возвращает фокус на страницу сайта: popup запоминает последнюю активную вкладку. */
async function focusSite(page: Page): Promise<void> {
  await page.bringToFront();
  await page.waitForTimeout(400);
}

async function openOptions(): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/options.html`);
  await page.waitForSelector('#site-enabled');
  return page;
}

async function openWatch(url: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await focusSite(page);
  return page;
}

test('настройки: функция выключена по умолчанию и предупреждение на месте', async () => {
  const options = await openOptions();
  await expect(options.locator('#site-enabled')).not.toBeChecked();
  const warning = options.locator('#site-warning');
  await expect(warning).toContainText('выключена по умолчанию');
  await expect(warning).toContainText('1299');
  await expect(warning).toContainText('Chrome Web Store');
  await expect(warning).toContainText('Firefox AMO');
  await expect(options.locator('#companion-url')).toHaveValue('http://127.0.0.1:8791');
});

test('настройки не принимают внешний адрес helper\'а', async () => {
  const options = await openOptions();
  await options.locator('#companion-url').fill('http://example.com:8791');
  await options.locator('#site-save').click();
  await expect(options.locator('#message')).toContainText('только на этом компьютере');
});

test('включаем импорт: helper отвечает и показывает версии', async () => {
  const options = await openOptions();
  await options.locator('#companion-url').fill(`http://127.0.0.1:${helperPort}`);
  await options.locator('#site-enabled').check();
  await options.locator('#site-save').click();
  const status = options.locator('[data-testid="helper-status"]');
  await expect(status).toHaveAttribute('data-state', 'ready', { timeout: 20_000 });
  await expect(status).toContainText('2026.11.23');
});

test('прямой детект не сломан при включённом импорте', async () => {
  const page = await context.newPage();
  await page.goto(`${fixtures.baseUrl}/pages/html5-mp4.html`, { waitUntil: 'domcontentloaded' });
  await page.locator('video').evaluate((video: HTMLVideoElement) => video.play().catch(() => undefined));
  await focusSite(page);
  const popup = await openPopup();
  await expect(popup.locator('[data-testid="candidate"][data-source-type="direct"]').first()).toBeVisible({ timeout: 20_000 });
});

test('карточка YouTube: честная ошибка без helper, затем качества и скачивание', async () => {
  helperAvailable = false;
  await openWatch('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  const popup = await openPopup();
  const card = popup.locator('[data-testid="candidate"][data-source-type="page"]').first();
  await expect(card).toBeVisible({ timeout: 20_000 });
  await expect(card).toHaveAttribute('data-downloadability', 'companion');
  await expect(card).toHaveAttribute('data-site', 'youtube');
  await expect(card).toContainText('локальный помощник');
  await expect(card).toContainText('Расширение само не разбирает страницу');

  await card.getByTestId('site-check').click();
  const error = card.getByTestId('site-error');
  await expect(error).toBeVisible({ timeout: 20_000 });
  await expect(error).toHaveAttribute('data-code', 'helper-unreachable');
  await expect(error).toContainText('uvd-companion');
  await expect(error).toContainText('Запустите');

  helperAvailable = true;
  await card.getByTestId('site-check').click();
  await expect(card.getByTestId('site-quality-select')).toBeVisible({ timeout: 20_000 });
  const labels = (await card.getByTestId('site-quality-select').locator('option').allTextContents()).join(' | ');
  expect(labels).toContain('1080p');
  expect(labels).toContain('360p');
  expect(labels).toContain('Только звук');
  await expect(card).not.toContainText('Сайт требует вход');

  await card.getByTestId('site-quality-select').selectOption('v:720:mp4');
  await card.getByTestId('site-download').click();
  await expect.poll(() => lastChoice, { timeout: 20_000 }).toBe('v:720:mp4');
  await expect(card).toHaveAttribute('data-download-state', /completed|verifying|downloading/, { timeout: 25_000 });
});

test('карточка VK определяется как vk и спрашивает helper с site=vk', async () => {
  await openWatch('https://vk.com/video-22822305_456241864');
  const popup = await openPopup();
  const card = popup.locator('[data-testid="candidate"][data-source-type="page"]').first();
  await expect(card).toBeVisible({ timeout: 20_000 });
  await expect(card).toHaveAttribute('data-site', 'vk');
  await expect(card).toContainText('VK Видео');
  await card.getByTestId('site-check').click();
  await expect(card.getByTestId('site-quality-select')).toBeVisible({ timeout: 20_000 });
  expect(lastProbeSite).toBe('vk');
});

test('выключение функции убирает площадочную карточку', async () => {
  const options = await openOptions();
  await options.locator('#site-enabled').uncheck();
  await options.locator('#site-save').click();
  await expect(options.locator('#message')).toContainText('Импорт выключен');

  await openWatch('https://vk.com/video-22822305_456241864');
  const popup = await openPopup();
  await expect(popup.locator('[data-testid="candidate"][data-source-type="page"]')).toHaveCount(0, { timeout: 20_000 });
  await expect(popup.locator('body')).not.toContainText('Скачать через helper');
});

test('настройки скорости: значения по умолчанию, валидация и сохранение', async () => {
  const options = await openOptions();
  const connections = options.locator('#connections-per-file');
  const files = options.locator('#files-at-once');
  await expect(connections).toHaveValue('6');
  await expect(files).toHaveValue('2');
  await expect(options.locator('#download-hint')).toContainText('не всегда быстрее');

  // Значение выше предела не сохраняется и не уходит в storage.
  await connections.fill('99');
  await options.locator('#download-save').click();
  await expect(options.locator('#download-message')).toContainText('от 1 до 16');

  await connections.fill('8');
  await files.fill('3');
  await options.locator('#download-save').click();
  await expect(options.locator('#download-message')).toContainText('Сохранено');

  await options.reload();
  await options.waitForSelector('#connections-per-file');
  await expect(options.locator('#connections-per-file')).toHaveValue('8');
  await expect(options.locator('#files-at-once')).toHaveValue('3');

  // Возвращаем значения по умолчанию, чтобы не влиять на другие тесты.
  await options.locator('#connections-per-file').fill('6');
  await options.locator('#files-at-once').fill('2');
  await options.locator('#download-save').click();
  await expect(options.locator('#download-message')).toContainText('Сохранено');
});
