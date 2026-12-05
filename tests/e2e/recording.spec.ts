import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { chromium } from 'playwright';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const extensionSource = path.join(root, 'dist/chrome');

let server: FixtureServer;
let context: BrowserContext;
let extensionId = '';
let downloadDir = '';

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  server = await startFixtureServer(0);
  const extensionDir = prepareExtension(new URL(server.baseUrl).origin);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uvd-rec-'));
  downloadDir = path.join(root, 'test-results/record-downloads');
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
      // tabCapture в тесте без интерактивного подтверждения требует эти флаги.
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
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

test('R01 живой HLS пишется с ротацией окна без повторных сегментов', async ({ request }) => {
  await request.get(`${server.baseUrl}/media/live-reset`);
  await openSite('/pages/hls-live-rotate.html');
  const popup = await openPopup();
  const card = await waitForCard(popup, '/media/live-rotate.m3u8');
  await expect(card).toHaveAttribute('data-downloadability', 'record-only');
  await card.getByTestId('record').click();

  // Окно сдвигается на один сегмент за чтение: к третьему чтению должно быть
  // больше трёх уникальных сегментов и ни одного повторного скачивания.
  await expect.poll(async () => Number(await card.getAttribute('data-segment-done')), { timeout: 25_000 }).toBeGreaterThanOrEqual(4);
  await expect(popup.getByTestId('recording-panel')).toBeVisible();
  await expect(popup.getByTestId('recording-title')).toContainText('Пишем');

  await popup.getByTestId('record-stop').click();
  await expect(card).toHaveAttribute('data-download-state', 'completed', { timeout: 30_000 });
  const saved = await card.getAttribute('data-saved-path');
  expect(saved && fs.existsSync(saved)).toBeTruthy();
  const media = probe(saved!);
  expect(media.format.format_name).toContain('mpegts');
  expect(Number(media.format.duration)).toBeGreaterThan(2);

  const stats = await request.get(`${server.baseUrl}/media/live-rotate-stats`);
  const body = await stats.json() as { reads: number; segments: Record<string, number> };
  expect(body.reads).toBeGreaterThanOrEqual(3);
  const hits = Object.values(body.segments);
  expect(hits.length).toBeGreaterThanOrEqual(4);
  // Ключевая проверка дедупликации: ни один сегмент не скачан дважды.
  expect(hits.every((count) => count === 1)).toBe(true);
});

test('R02 панель записи переживает закрытие popup и показывает таймер', async ({ request }) => {
  await request.get(`${server.baseUrl}/media/live-reset`);
  await openSite('/pages/hls-live-rotate.html');
  const first = await openPopup();
  const card = await waitForCard(first, '/media/live-rotate.m3u8');
  await card.getByTestId('record').click();
  await expect.poll(async () => Number(await card.getAttribute('data-segment-done')), { timeout: 25_000 }).toBeGreaterThanOrEqual(2);

  // Закрываем popup — запись должна продолжаться в фоне.
  await first.close();
  await expect.poll(async () => {
    const stats = await request.get(`${server.baseUrl}/media/live-rotate-stats`);
    const body = await stats.json() as { segments: Record<string, number> };
    return Object.keys(body.segments).length;
  }, { timeout: 20_000 }).toBeGreaterThanOrEqual(4);

  const second = await openPopup();
  await expect(second.getByTestId('recording-panel')).toBeVisible();
  await expect(second.getByTestId('recording-title')).toContainText('Пишем');
  await expect(second.getByTestId('recording-title')).toContainText(':');
  await second.getByTestId('record-pause').click();
  await expect(second.getByTestId('recording-title')).toContainText('Пауза');
  await second.getByTestId('record-pause').click();
  await expect(second.getByTestId('recording-title')).toContainText('Пишем');
  await second.getByTestId('record-stop').click();
  await expect(second.getByTestId('recording-title')).toContainText('Файл сохранён', { timeout: 30_000 });
});

test('R03 служебная страница отклоняется с конкретной причиной', async () => {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.waitForSelector('[data-testid="status"]');
  // Вкладки расширения и служебные страницы браузер не отдаёт в захват.
  // Запись должна отказать с объяснением, а не молча ничего не сделать.
  const response = await page.evaluate(async () => {
    const target = globalThis as unknown as { browser?: { runtime?: { sendMessage: (m: unknown) => Promise<unknown> } } };
    return target.browser?.runtime?.sendMessage({ type: 'RECORD_TAB_LOCAL', tabId: 0 }) ?? null;
  });
  expect(response).toMatchObject({ ok: false });
  expect(String((response as { error?: string })?.error || '')).toContain('вкладк');
});

test('R04 запись вкладки сообщает причину, а не молчит', async () => {
  await openSite('/pages/html5-mp4.html');
  const popup = await openPopup();
  await expect(popup.getByTestId('grant-access')).toBeHidden();
  const response = await popup.evaluate(async () => {
    const b = (globalThis as unknown as { browser: { runtime: { sendMessage: (m: unknown) => Promise<unknown> } } }).browser;
    const tab = await b.runtime.sendMessage({ type: 'RESOLVE_TAB' }) as { tabId?: number };
    return b.runtime.sendMessage({ type: 'RECORD_TAB_START', tabId: tab.tabId });
  }) as { ok?: boolean; code?: string; error?: string; action?: string; tape?: { phase?: string } };
  if (response.ok === true) {
    // В окружении с рабочим захватом запись стартовала: это тоже валидный исход,
    // но панель обязана показать состояние и кнопку «Стоп».
    await expect.poll(async () => popup.getByTestId('recording-panel').isVisible()).toBe(true);
    const stop = await popup.evaluate(async () => {
      const b = (globalThis as unknown as { browser: { runtime: { sendMessage: (m: unknown) => Promise<unknown> } } }).browser;
      const tapes = await b.runtime.sendMessage({ type: 'GET_TAPES' }) as { tapes?: Array<{ id: string; phase: string }> };
      const active = tapes.tapes?.find((tape) => tape.phase !== 'saved' && tape.phase !== 'failed');
      return active ? b.runtime.sendMessage({ type: 'RECORD_TAPE_STOP', tapeId: active.id }) : null;
    });
    expect(stop).toBeTruthy();
    return;
  }
  // Без жеста пользователя Chrome отвечает `not-invoked`: причина и действие
  // должны быть конкретными, а не «что-то пошло не так».
  expect(response.code).toBe('not-invoked');
  expect(response.error).toContain('Chrome');
  expect(response.action).toContain('значок расширения');
});

function probe(file: string): { format: { duration?: string; format_name?: string }; streams: Array<{ codec_type?: string }> } {
  const result = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration,format_name:stream=codec_type', '-of', 'json', file], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr || 'ffprobe не смог прочитать файл');
  return JSON.parse(result.stdout) as { format: { duration?: string; format_name?: string }; streams: Array<{ codec_type?: string }> };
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
  return page;
}

async function waitForCard(popup: Page, pathname: string) {
  const card = popup.locator(`[data-testid="candidate"][data-archived="false"][data-pathname="${pathname}"]`).first();
  try {
    await expect(card).toBeVisible({ timeout: 15_000 });
  } catch (error) {
    console.log(await popup.locator('body').innerText());
    throw error;
  }
  return card;
}

function prepareExtension(origin: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uvd-ext-rec-'));
  fs.cpSync(extensionSource, dir, { recursive: true });
  const manifestPath = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { host_permissions?: string[] };
  manifest.host_permissions = [`${origin}/*`];
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return dir;
}
