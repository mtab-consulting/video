import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type BrowserContext, type Page, type Worker } from '@playwright/test';
import { chromium } from 'playwright';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server';
import { RANGE_FALLBACK_WARNING } from '../../extension/src/common/download-status';

/**
 * Два дефекта статусов загрузки, оба видны только в настоящем Chromium.
 *
 * В service worker MV3 нет `URL.createObjectURL`, поэтому прямая загрузка
 * уходит в offscreen-документ: именно на этом пути терялось предупреждение
 * про `Range`, а стадия очереди писалась в `action`, оставаясь `validating`.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const extensionSource = path.join(root, 'dist/chrome');

let server: FixtureServer;
let context: BrowserContext;
let extensionId = '';
let downloadDir = '';
let worker: Worker;

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  server = await startFixtureServer(0);
  const extensionDir = prepareExtension(new URL(server.baseUrl).origin);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uvd-status-'));
  downloadDir = path.join(root, 'test-results/status-downloads');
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
  let [started] = context.serviceWorkers();
  if (!started) started = await context.waitForEvent('serviceworker', { timeout: 20_000 });
  worker = started;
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
  // Предел возвращаем к значению по умолчанию, чтобы тест не влиял на соседей.
  const options = await openOptions();
  await options.locator('#files-at-once').fill('2');
  await options.locator('#download-save').click();
  await expect(options.locator('#download-message')).toContainText('Сохранено');
  await options.close();
});

test('предупреждение offscreen-пути доезжает до карточки и не выглядит ошибкой', async () => {
  await openSite('/pages/slow-direct.html');
  const popup = await openPopup();
  const card = await waitForCard(popup, '/slow/file');
  await card.getByTestId('download').click();

  // В service worker MV3 нет `URL.createObjectURL`, поэтому прямая загрузка
  // обязана идти через offscreen-документ — иначе тест проверяет не тот путь.
  await expect.poll(offscreenOpen, { timeout: 20_000 }).toBe(true);

  await expect(card).toHaveAttribute('data-download-state', 'completed', { timeout: 60_000 });
  const saved = await card.getAttribute('data-saved-path');
  expect(saved && fs.existsSync(saved)).toBeTruthy();
  expect(fs.statSync(saved!).size).toBeGreaterThan(1000);

  const warning = card.getByTestId('candidate-warning');
  await expect(warning).toBeVisible();
  await expect(warning).toHaveText(RANGE_FALLBACK_WARNING);
  // Это именно предупреждение: файл сохранён и ошибкой загрузка не считается.
  await expect(card.getByTestId('candidate-error')).toHaveCount(0);
  await expect(card.getByTestId('saved-file')).toContainText('Файл сохранён');
});

test('карточка показывает стадию очереди отдельным статусом', async () => {
  const options = await openOptions();
  await options.locator('#files-at-once').fill('1');
  await options.locator('#download-save').click();
  await expect(options.locator('#download-message')).toContainText('Сохранено');
  await options.close();

  await openSite('/pages/two-direct.html');
  const popup = await openPopup();
  const slow = await waitForCard(popup, '/slow/file');
  const fast = await waitForCard(popup, '/media/sample.mp4');

  await slow.getByTestId('download').click();
  // Первый файл занимает единственное место: второй обязан ждать.
  await expect(slow).toHaveAttribute('data-download-state', /downloading|verifying/, { timeout: 20_000 });
  await expect(fast.getByTestId('download')).toBeEnabled({ timeout: 20_000 });
  await fast.getByTestId('download').click();

  await expect(fast).toHaveAttribute('data-download-state', 'queued', { timeout: 20_000 });
  const progress = fast.getByTestId('download-progress');
  await expect(progress).toHaveAttribute('data-state', 'queued');
  await expect(progress.getByText('В очереди', { exact: true })).toBeVisible();
  await expect(progress).toContainText('не больше 1 файла');
  // Именно этого подменённого текста быть не должно.
  await expect(progress).not.toContainText('Проверяем источник');
  await expect(fast.getByTestId('download')).toHaveText('В очереди…');
  await expect(fast.getByTestId('cancel-download')).toBeVisible();

  // Место освободилось — задача сама уходит из очереди и доходит до конца.
  await expect(fast).toHaveAttribute('data-download-state', 'completed', { timeout: 60_000 });
  const saved = await fast.getAttribute('data-saved-path');
  expect(saved && fs.existsSync(saved)).toBeTruthy();
  expect(fs.statSync(saved!).size).toBeGreaterThan(1000);
});

async function openSite(pathname: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`${server.baseUrl}${pathname}`, { waitUntil: 'domcontentloaded' });
  return page;
}

async function openPopup(): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.waitForSelector('[data-testid="status"]');
  return page;
}

async function openOptions(): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/options.html`);
  await page.waitForSelector('#files-at-once');
  return page;
}

/** Открыт ли offscreen-документ: по нему видно, какой путь реально работает. */
async function offscreenOpen(): Promise<boolean> {
  return worker.evaluate(async () => {
    const chrome = (globalThis as unknown as { chrome?: { offscreen?: { hasDocument: () => Promise<boolean> } } }).chrome;
    if (!chrome?.offscreen) return false;
    return chrome.offscreen.hasDocument();
  });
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uvd-ext-status-'));
  fs.cpSync(extensionSource, dir, { recursive: true });
  const manifestPath = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { host_permissions?: string[] };
  manifest.host_permissions = [`${origin}/*`];
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return dir;
}
