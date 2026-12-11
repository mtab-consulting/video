import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { chromium } from 'playwright';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server';

/**
 * Сетевые срывы на настоящем браузере: фикстура рвёт сокеты посреди тела и до
 * заголовков (`fixtures/flaky-source.ts`), а чужой CDN отказывает без
 * CORS-заголовков. Firefox и Chrome отдают оба случая как reject `fetch`
 * («NetworkError when attempting to fetch resource.» / «Failed to fetch»).
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const extensionSource = path.join(root, 'dist/chrome');
const videoDir = process.env.UVD_VIDEO_DIR;

let server: FixtureServer;
let context: BrowserContext;
let extensionId = '';

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  server = await startFixtureServer(0);
  const extensionDir = prepareExtension(new URL(server.baseUrl).origin);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uvd-network-'));
  const downloadDir = path.join(root, 'test-results/network-downloads');
  fs.rmSync(downloadDir, { recursive: true, force: true });
  fs.mkdirSync(downloadDir, { recursive: true });
  const profile = path.join(userDataDir, 'Default');
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, 'Preferences'), JSON.stringify({
    download: { default_directory: downloadDir, prompt_for_download: false, directory_upgrade: true },
    safebrowsing: { enabled: false },
  }));
  context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    acceptDownloads: true,
    downloadsPath: downloadDir,
    viewport: { width: 900, height: 900 },
    ...(videoDir ? { recordVideo: { dir: videoDir, size: { width: 900, height: 900 } } } : {}),
    args: [
      `--disable-extensions-except=${extensionDir}`,
      `--load-extension=${extensionDir}`,
      '--disable-features=DisableLoadExtensionCommandLineSwitch',
      '--no-first-run',
      '--disable-default-apps',
      '--disable-sync',
      '--disable-popup-blocking',
    ],
  });
  context.on('serviceworker', (worker) => {
    worker.on('console', (message) => console.log(`[sw] ${message.text()}`));
  });
  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 20_000 });
  extensionId = new URL(worker.url()).host;
});

test.afterAll(async () => {
  await context?.close();
  await server?.close();
});

test.afterEach(async () => {
  for (const page of context.pages()) {
    if (page.url().startsWith('http') || page.url().startsWith('chrome-extension://')) await page.close().catch(() => undefined);
  }
});

test('обрывы соединения посреди файла докачиваются, файл целый', async () => {
  await openSite('/pages/flaky-direct.html');
  const popup = await openPopup();
  const card = await waitForCard(popup, '/flaky/file.mp4');
  await clickVisibly(popup, card.getByTestId('download'));

  await expect(card).toHaveAttribute('data-download-state', 'completed', { timeout: 60_000 });
  const saved = await card.getAttribute('data-saved-path');
  expect(saved && fs.existsSync(saved)).toBeTruthy();
  expect(fs.statSync(saved!).size).toBe(1024 * 1024);
  await expect(card.getByTestId('candidate-error')).toHaveCount(0);

  const stats = await flakyStats('cut');
  // Сервер действительно рвал соединения, а загрузка продолжала с места обрыва.
  expect(stats.cuts).toBe(2);
  expect(stats.drops).toBe(1);
  expect(stats.requests).toBeGreaterThan(5);
  await popup.waitForTimeout(800);
});

test('отказ чужого CDN без CORS: понятная причина и кнопка доступа к домену', async () => {
  await openSite('/pages/flaky-cdn.html');
  const popup = await openPopup();
  const card = await waitForCard(popup, '/flaky/file.mp4');
  await clickVisibly(popup, card.getByTestId('download'));

  await expect(card).toHaveAttribute('data-download-state', 'failed', { timeout: 60_000 });
  const cdnHost = `localhost:${server.port}`;
  const error = card.getByTestId('candidate-error');
  await expect(error).toContainText(`Сервер ${cdnHost} не отдал файл, а браузер скрыл его ответ: у расширения нет доступа к ${cdnHost}.`);
  await expect(error).toContainText(`Нажмите «Разрешить доступ» для ${cdnHost}`);
  await expect(error).not.toContainText('Повторы не обходят');

  const diagnostic = popup.locator(`[data-testid="diagnostic"][data-code="PERMISSION_REQUIRED"][data-origin="http://${cdnHost}"]`);
  await expect(diagnostic).toBeVisible({ timeout: 10_000 });
  await expect(diagnostic).toContainText('Нет доступа к серверу видео');
  await expect(diagnostic.getByTestId('allow-origin')).toBeVisible();
  await diagnostic.getByTestId('allow-origin').hover();

  const stats = await flakyStats('hidden');
  // Первый ответ пришёл, а 403 без CORS браузер скрыл: запросы повторялись,
  // но на четвёртой неудаче загрузка остановилась, а не крутилась вечно.
  expect(stats.refused).toBeGreaterThanOrEqual(4);
  expect(stats.requests).toBeLessThan(40);
  await popup.waitForTimeout(800);
});

async function flakyStats(id: string): Promise<{ requests: number; cuts: number; drops: number; refused: number }> {
  const response = await fetch(`${server.baseUrl}/flaky/stats?id=${id}`);
  return await response.json() as { requests: number; cuts: number; drops: number; refused: number };
}

async function openSite(pathname: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`${server.baseUrl}${pathname}`, { waitUntil: 'domcontentloaded' });
  return page;
}

async function openPopup(): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.waitForSelector('[data-testid="status"]');
  if (videoDir) await showCursor(page);
  return page;
}

/** Видимый курсор для записи: не ловит клики и идёт за мышью. */
async function showCursor(page: Page): Promise<void> {
  await page.evaluate(() => {
    const dot = document.createElement('div');
    dot.style.cssText = 'position:fixed;left:0;top:0;width:18px;height:18px;margin:-9px 0 0 -9px;border-radius:50%;background:rgba(220,30,30,.55);border:2px solid #fff;box-shadow:0 0 4px #000;pointer-events:none;z-index:2147483647;transition:transform .05s';
    document.documentElement.append(dot);
    document.addEventListener('mousemove', (event) => {
      dot.style.transform = `translate(${event.clientX}px, ${event.clientY}px)`;
    }, true);
  });
}

async function clickVisibly(page: Page, target: ReturnType<Page['locator']>): Promise<void> {
  await target.scrollIntoViewIfNeeded();
  const box = await target.boundingBox();
  if (box) await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 12 });
  await target.click();
}

async function waitForCard(popup: Page, pathname: string) {
  const card = popup.locator(`[data-testid="candidate"][data-archived="false"][data-pathname="${pathname}"]`).first();
  try {
    await expect(card).toBeVisible({ timeout: 20_000 });
  } catch (error) {
    console.log(await popup.locator('body').innerText());
    throw error;
  }
  return card;
}

function prepareExtension(origin: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uvd-ext-network-'));
  fs.cpSync(extensionSource, dir, { recursive: true });
  const manifestPath = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
    host_permissions?: string[];
    content_scripts?: Array<{ matches: string[] }>;
  };
  manifest.host_permissions = [`${origin}/*`];
  // `matches` content scripts тоже дают право на хост. Сужаем их до сайта
  // фикстур: так выглядит установка, где доступ выдан только своему сайту
  // (как советует README), а к CDN — нет.
  for (const script of manifest.content_scripts ?? []) script.matches = [`${origin}/*`];
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return dir;
}
