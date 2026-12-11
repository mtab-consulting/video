import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { chromium } from 'playwright';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const extensionSource = path.join(root, 'dist/chrome');

let server: FixtureServer;
let context: BrowserContext;
let extensionId = '';

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  server = await startFixtureServer(0);
  const extensionDir = prepareExtension(new URL(server.baseUrl).origin);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uvd-chrome-'));
  const downloadDir = path.join(root, 'test-results/downloads');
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

test('T01 прямой MP4 находится, маскируется и скачивается', async () => {
  const site = await openSite('/pages/html5-mp4.html');
  await site.locator('video').evaluate((video: HTMLVideoElement) => video.play().catch(() => undefined));
  const popup = await openPopup();
  await expect(popup.getByTestId('grant-access')).toBeHidden();
  const card = await waitForCard(popup, '/media/sample.mp4');
  await expect(card).toHaveAttribute('data-source-type', 'direct');
  await expect.poll(async () => Number(await card.getAttribute('data-duration'))).toBeGreaterThan(1.5);
  await expect.poll(async () => Number(await card.getAttribute('data-bytes'))).toBeGreaterThan(1000);
  await expect(card.getByText('Длительность')).toBeVisible();
  await expect(card.getByText('Размер')).toBeVisible();
  expect(await popup.locator('body').innerText()).not.toContain('supersecret');
  await popup.getByTestId('scan').click();
  await expect(popup.locator('[data-testid="candidate"][data-pathname="/media/sample.mp4"][data-archived="false"]')).toHaveCount(1);
  await card.getByTestId('download').click();
  await expect(card).toHaveAttribute('data-download-state', 'completed', { timeout: 30_000 });
  const saved = await card.getAttribute('data-saved-path');
  expect(saved && fs.existsSync(saved)).toBeTruthy();
  const size = fs.statSync(saved!).size;
  expect(size).toBeGreaterThan(1000);
  const media = probe(saved!);
  expect(media.streams.some((stream: { codec_type?: string }) => stream.codec_type === 'audio')).toBe(true);
  expect(media.streams.some((stream: { codec_type?: string }) => stream.codec_type === 'video')).toBe(true);
  expect(Number(media.format.duration)).toBeGreaterThan(1.5);
  expect(Number(media.format.duration)).toBeLessThan(3);
  await popup.getByTestId('copy-report').click();
  const report = await popup.getByTestId('report-json').innerText();
  expect(report).not.toContain('supersecret');
  expect(report).toContain('token=***');
  const version = (JSON.parse(fs.readFileSync(path.join(extensionSource, 'manifest.json'), 'utf8')) as { version: string }).version;
  expect(report.split('\n')[1]).toMatch(new RegExp(`"build": "Universal Video Detector ${version.replace(/\./g, '\\.')}, commit [0-9a-f]{7,}(-dirty)?, собрано \\d{4}-\\d\\d-\\d\\dT`));
  await expect(popup.getByTestId('build-stamp')).toContainText(`Сборка ${version} · commit `);
  const options = await context.newPage();
  await options.goto(`chrome-extension://${extensionId}/options.html`);
  await expect(options.getByTestId('build-stamp')).toHaveText(await popup.getByTestId('build-stamp').innerText());
});

test('T02 WebM находится по source', async () => {
  await openSite('/pages/html5-webm.html');
  const popup = await openPopup();
  const card = await waitForCard(popup, '/media/sample.webm');
  await expect(card).toHaveAttribute('data-source-type', 'direct');
  await expect(card).toHaveAttribute('data-mime', /webm/);
});

test('T03 адрес без расширения находится по MIME video/mp4', async () => {
  await openSite('/pages/mime-no-ext.html');
  const popup = await openPopup();
  const card = await waitForCard(popup, '/media/clip');
  await expect(card).toHaveAttribute('data-mime', 'video/mp4', { timeout: 15_000 });
  await expect(card).toHaveAttribute('data-origins', /webrequest/);
  await expect(card).toHaveAttribute('data-source-type', 'direct');
});

test('T04 Open Graph помечается как metadata', async () => {
  await openSite('/pages/og-video.html');
  const popup = await openPopup();
  const card = await waitForCard(popup, '/media/sample.mp4');
  await expect(card).toHaveAttribute('data-origins', /metadata/);
  await expect(popup.getByText('Ролик из Open Graph')).toBeVisible();
});

test('T05 JSON-LD VideoObject.contentUrl находится', async () => {
  await openSite('/pages/jsonld.html');
  const popup = await openPopup();
  const card = await waitForCard(popup, '/media/sample.mp4');
  await expect(card).toHaveAttribute('data-origins', /metadata/);
  await expect(popup.getByText('Урок JSON-LD')).toBeVisible();
  await expect(popup.locator('[data-testid="candidate"]')).toHaveCount(1);
});

test('T06 видео внутри разрешённого iframe находится', async () => {
  await openSite('/pages/iframe.html');
  const popup = await openPopup();
  const card = await waitForCard(popup, '/media/sample.mp4');
  await expect(card).toHaveAttribute('data-origins', /iframe/);
});

test('T07 чужой iframe сообщает о недостающем доступе', async () => {
  await openSite('/pages/iframe-cross.html');
  const popup = await openPopup();
  const diagnostic = popup.locator('[data-testid="diagnostic"][data-code="PERMISSION_REQUIRED"]');
  await expect(diagnostic).toBeVisible();
  await expect(diagnostic).toContainText('localhost');
  await expect(diagnostic).toContainText('требуется доступ');
  await expect(popup.getByText('Источники пока не найдены')).toHaveCount(0);
  await expect(popup.locator('[data-code="NO_MEDIA_DOM"]')).toHaveCount(0);
});

test('T08 видео, появившееся через 2 секунды, обнаруживается', async () => {
  await openSite('/pages/dynamic.html');
  const popup = await openPopup();
  await waitForCard(popup, '/media/sample.mp4');
});

test('T09 SPA оставляет новый ролик и помечает старый прошлой сессией', async () => {
  const site = await openSite('/pages/spa.html');
  const popup = await openPopup();
  await waitForCard(popup, '/media/sample.mp4');
  await site.getByRole('button', { name: 'Следующий ролик' }).click();
  await expect(popup.locator('[data-testid="candidate"][data-archived="false"][data-pathname="/media/sample.webm"]')).toBeVisible();
  await expect(popup.locator('[data-testid="candidate"][data-archived="true"][data-pathname="/media/sample.mp4"]')).toBeVisible();
  await expect(popup.getByRole('heading', { name: 'Прошлая сессия' })).toBeVisible();
});

test('T10 ресурс, загруженный до popup, виден через сеть или resource timing', async () => {
  const site = await openSite('/pages/early-media.html');
  await site.waitForFunction(() => {
    const video = document.querySelector('video');
    return Boolean(video && video.readyState >= 2);
  });
  const popup = await openPopup();
  const card = await waitForCard(popup, '/media/sample.mp4');
  await expect(card).toHaveAttribute('data-origins', /webrequest|resource-timing/);
});

test('T24 ответы 401, 403 и просроченная ссылка не помечаются готовыми', async () => {
  await openSite('/pages/http-errors.html');
  const popup = await openPopup();
  const protectedCard = popup.locator('[data-testid="candidate"][data-pathname="/media/protected.mp4"]');
  const forbiddenCard = popup.locator('[data-testid="candidate"][data-pathname="/media/forbidden.mp4"]');
  const expiredCard = popup.locator('[data-testid="candidate"][data-pathname="/media/expired.mp4"]');
  await expect(protectedCard).toHaveAttribute('data-validation', 'forbidden');
  await expect(forbiddenCard).toHaveAttribute('data-validation', 'forbidden');
  await expect(expiredCard).toHaveAttribute('data-validation', 'expired');
  await expect(popup.getByTestId('download')).toHaveCount(0);
  await expect(popup.locator('[data-code="HTTP_401_403"]')).toBeVisible();
  await expect(popup.locator('[data-code="EXPIRED_LINK"]')).toBeVisible();
  await expect(popup.getByText('Файл сохранён')).toHaveCount(0);
});

test('T20 blob-плеер не скачивается, рядом находится HLS', async () => {
  await openSite('/pages/blob-hls.html');
  const popup = await openPopup();
  const hls = await waitForCard(popup, '/media/master.m3u8');
  await expect(hls).toHaveAttribute('data-source-type', 'hls');
  await expect(hls).toHaveAttribute('data-variant-count', '2');
  await expect(hls).toHaveAttribute('data-downloadability', 'assemble');
  await expect(hls.getByTestId('download')).toHaveCount(0);
  await expect(hls.getByTestId('variants')).toHaveText('360p · 720p');
  await expect(hls.getByTestId('audio-tracks')).toContainText('Русский');
  const blob = popup.locator('[data-testid="candidate"][data-archived="false"][data-source-type="blob-file"]');
  await expect(blob).toHaveCount(1);
  await expect(blob.getByTestId('download')).toHaveCount(0);
  await expect(popup.locator('[data-testid="candidate"][data-archived="false"]').first()).toHaveAttribute('data-source-type', 'hls');
  expect(await popup.locator('body').innerText()).not.toContain('keepme');
  await expect(popup.locator('[data-code="MANIFEST_DETECTED"]')).toBeVisible();
  await expect(popup.locator('[data-code="BLOB_MSE"]')).toContainText('Сетевой манифест уже есть');
});

test('T21 HLS без расширения узнаётся по MIME', async () => {
  await openSite('/pages/mime-hls.html');
  const popup = await openPopup();
  const card = await waitForCard(popup, '/media/stream');
  await expect(card).toHaveAttribute('data-source-type', 'hls');
  await expect(card).toHaveAttribute('data-mime', 'application/vnd.apple.mpegurl');
  await expect(card).toHaveAttribute('data-origins', /fetch-hook|webrequest/);
  expect(await popup.locator('body').innerText()).not.toContain('id=123');
});

test('T22 fetch JSON отдаёт адрес плейлиста', async () => {
  await openSite('/pages/fetch-json.html');
  const popup = await openPopup();
  const card = await waitForCard(popup, '/media/from-fetch.m3u8');
  await expect(card).toHaveAttribute('data-source-type', 'hls');
  await expect(card).toHaveAttribute('data-origins', /player-config/);
  await expect(card).toHaveAttribute('data-origins', /fetch-hook/);
  expect(await popup.locator('body').innerText()).not.toContain('keepme');
});

test('T23 XHR JSON находится без src в DOM', async () => {
  await openSite('/pages/xhr-json.html');
  const popup = await openPopup();
  const card = await waitForCard(popup, '/media/from-xhr.m3u8');
  await expect(card).toHaveAttribute('data-source-type', 'hls');
  await expect(card).toHaveAttribute('data-origins', /xhr-hook/);
  await expect(popup.locator('[data-testid="candidate"][data-source-type="direct"]')).toHaveCount(0);
});

test('T25 редирект на другой хост просит доступ', async () => {
  await openSite('/pages/redirect-cdn.html');
  const popup = await openPopup();
  const diagnostic = popup.locator(`[data-testid="diagnostic"][data-code="PERMISSION_REQUIRED"][data-origin="http://localhost:${server.port}"]`);
  await expect(diagnostic).toBeVisible({ timeout: 15_000 });
  await expect(popup.locator('[data-code="NO_MEDIA_DOM"]')).toHaveCount(0);
});

test('T26 два HLS и сегменты группируются', async () => {
  await openSite('/pages/two-hls.html');
  const popup = await openPopup();
  const first = await waitForCard(popup, '/media/hls/a/index.m3u8');
  const second = await waitForCard(popup, '/media/hls/b/index.m3u8');
  await expect(popup.locator('[data-testid="candidate"][data-archived="false"]')).toHaveCount(2);
  await expect.poll(async () => Number(await first.getAttribute('data-segment-count'))).toBe(8);
  await expect.poll(async () => Number(await second.getAttribute('data-segment-count'))).toBe(8);
  await expect(popup.locator('[data-testid="candidate"][data-pathname$=".ts"]')).toHaveCount(0);
});

test('HLS с SAMPLE-AES помечается DRM и не скачивается', async () => {
  await openSite('/pages/drm-hls.html');
  const popup = await openPopup();
  const card = await waitForCard(popup, '/media/drm.m3u8');
  await expect(card).toHaveAttribute('data-drm', 'confirmed');
  await expect(card).toHaveAttribute('data-downloadability', 'unsupported');
  await expect(card.getByTestId('download')).toHaveCount(0);
  await expect(popup.locator('[data-code="DRM_PROTECTED"]')).toBeVisible();
  expect(await popup.locator('body').innerText()).not.toContain('skd://');
});

test('T12 HLS MPEG-TS собирается в файл со звуком', async () => {
  await openSite('/pages/hls-vod.html');
  const popup = await openPopup();
  const card = await waitForCard(popup, '/media/hls-vod.m3u8');
  await expect(card).toHaveAttribute('data-downloadability', 'assemble');
  await card.getByTestId('assemble').click();
  await expect(card).toHaveAttribute('data-download-state', 'completed', { timeout: 30_000 });
  const saved = await card.getAttribute('data-saved-path');
  expect(saved && fs.existsSync(saved)).toBeTruthy();
  const media = probe(saved!);
  expect(media.format.format_name).toContain('mpegts');
  expect(media.streams.some((stream) => stream.codec_type === 'audio')).toBe(true);
  expect(media.streams.some((stream) => stream.codec_type === 'video')).toBe(true);
  expect(Number(media.format.duration)).toBeGreaterThan(1.5);
  expect(Number(media.format.duration)).toBeLessThan(3);
});

test('T13 HLS fMP4 склеивает init и фрагменты', async () => {
  await openSite('/pages/hls-fmp4.html');
  const popup = await openPopup();
  const card = await waitForCard(popup, '/media/hls-fmp4.m3u8');
  await card.getByTestId('assemble').click();
  await expect(card).toHaveAttribute('data-download-state', 'completed', { timeout: 30_000 });
  const saved = await card.getAttribute('data-saved-path');
  expect(saved && fs.existsSync(saved)).toBeTruthy();
  const media = probe(saved!);
  expect(media.format.format_name).toMatch(/mp4|mov/);
  expect(media.streams.some((stream) => stream.codec_type === 'video')).toBe(true);
  expect(media.streams.some((stream) => stream.codec_type === 'audio')).toBe(true);
  expect(Number(media.format.duration)).toBeGreaterThan(1.5);
  expect(Number(media.format.duration)).toBeLessThan(3);
});

test('T16 прямой эфир пишется с текущего окна без повторных сегментов', async ({ request }) => {
  await request.get(`${server.baseUrl}/media/live-reset`);
  await openSite('/pages/hls-live.html');
  const popup = await openPopup();
  const card = await waitForCard(popup, '/media/live.m3u8');
  await expect(card).toHaveAttribute('data-downloadability', 'record-only');
  await expect(card.getByTestId('record')).toBeVisible();
  await card.getByTestId('record').click();
  await expect.poll(async () => Number(await card.getAttribute('data-segment-done')), { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
  await card.getByTestId('stop-record').click();
  await expect(card).toHaveAttribute('data-download-state', 'completed', { timeout: 30_000 });
  const saved = await card.getAttribute('data-saved-path');
  expect(saved && fs.existsSync(saved)).toBeTruthy();
  const media = probe(saved!);
  expect(media.format.format_name).toContain('mpegts');
  const one = fs.statSync(path.join(root, 'fixtures/media/hls-vod-seg-0.ts')).size;
  expect(fs.statSync(saved!).size).toBeGreaterThan(one);
  const stats = await request.get(`${server.baseUrl}/media/live-stats`);
  const counts = await stats.json() as Record<string, number>;
  const hits = Object.values(counts);
  expect(hits.length).toBeGreaterThanOrEqual(2);
  expect(hits.every((count) => count === 1)).toBe(true);
});

test('T14 подпись в относительном адресе сегмента доходит до сервера', async () => {
  await openSite('/pages/hls-signed.html');
  const popup = await openPopup();
  const card = await waitForCard(popup, '/media/hls-signed.m3u8');
  await card.getByTestId('assemble').click();
  await expect(card).toHaveAttribute('data-download-state', 'completed', { timeout: 30_000 });
  expect(await popup.locator('body').innerText()).not.toContain('keepme');
  const saved = await card.getAttribute('data-saved-path');
  expect(saved && fs.existsSync(saved)).toBeTruthy();
  const media = probe(saved!);
  expect(Number(media.format.duration)).toBeGreaterThan(1.5);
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
  // Диалог optional permission рисуется вне страницы, и тест его не подтверждает.
  // В тестовой копии фикстурный origin выдан при установке. localhost остаётся без доступа.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uvd-ext-'));
  fs.cpSync(extensionSource, dir, { recursive: true });
  const manifestPath = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { host_permissions?: string[] };
  manifest.host_permissions = [`${origin}/*`];
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return dir;
}

function probe(file: string): { streams: Array<{ codec_type?: string }>; format: { duration?: string; format_name?: string } } {
  const result = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration,format_name:stream=codec_type', '-of', 'json', file], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr || 'ffprobe не смог прочитать файл');
  return JSON.parse(result.stdout) as { streams: Array<{ codec_type?: string }>; format: { duration?: string; format_name?: string } };
}
