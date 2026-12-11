import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server';
import { launchFirefox, type Firefox } from './firefox-bidi';

/**
 * Firefox-путь загрузки на настоящем Firefox: фон — event page, `fetch` идёт
 * из него. Без доступа к домену CDN запрос подчиняется CORS, и отказ сервера
 * без CORS-заголовков Firefox отдаёт как «NetworkError when attempting to
 * fetch resource.» — ровно та ошибка, на которую жаловались.
 *
 * Нужен Firefox ≥ 138: `FIREFOX_BINARY=/path/to/firefox npx vitest run tests/integration/firefox-network.test.ts`.
 * Без переменной тест пропускается.
 */
const binary = process.env.FIREFOX_BINARY;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

type TaskView = { state?: string; error?: string; action?: string; diagnostics: Array<{ code: string; subject?: string; title: string }> };

describe.skipIf(!binary)('Firefox: сетевые срывы загрузки', () => {
  let server: FixtureServer;
  let firefox: Firefox;
  let extensionPage = '';

  beforeAll(async () => {
    server = await startFixtureServer(0);
    const extensionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uvd-ext-firefox-'));
    fs.cpSync(path.join(root, 'dist/firefox'), extensionDir, { recursive: true });
    const manifestPath = path.join(extensionDir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { host_permissions?: string[] };
    manifest.host_permissions = ['http://127.0.0.1/*'];
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    firefox = await launchFirefox(binary!, fs.mkdtempSync(path.join(os.tmpdir(), 'uvd-firefox-downloads-')));
    await firefox.send('webExtension.install', { extensionData: { type: 'path', path: extensionDir } });
    extensionPage = await firefox.openExtensionPage('options.html');
    // Временное дополнение получает и права content scripts на все сайты.
    // Оставляем только сайт фикстур: доступ к CDN пользователь даёт сам.
    await firefox.evaluate(extensionPage, `browser.permissions.remove({ origins: ['http://*/*', 'https://*/*'] }).then(() => 'ok')`);
  }, 60_000);

  afterAll(async () => {
    await firefox?.close();
    await server?.close();
  });

  it('обрывы посреди тела и до заголовков докачиваются', async () => {
    const task = await download('/pages/flaky-direct.html');
    expect(task.state).toBe('completed');
    expect(task.error).toBeUndefined();
    const stats = await (await fetch(`${server.baseUrl}/flaky/stats?id=cut`)).json() as { cuts: number; drops: number };
    expect(stats.cuts).toBe(2);
    expect(stats.drops).toBe(1);
  }, 60_000);

  it('скрытый CORS отказ CDN объясняется и даёт кнопку доступа', async () => {
    const task = await download('/pages/flaky-cdn.html');
    const host = `localhost:${server.port}`;
    expect(task.state).toBe('failed');
    expect(task.error).toBe(`Сервер ${host} не отдал файл, а браузер скрыл его ответ: у расширения нет доступа к ${host}.`);
    expect(task.action).toContain(`«Разрешить доступ» для ${host}`);
    expect(task.diagnostics).toContainEqual(expect.objectContaining({
      code: 'PERMISSION_REQUIRED',
      subject: `http://${host}`,
      title: 'Нет доступа к серверу видео',
    }));
  }, 60_000);

  async function download(page: string): Promise<TaskView> {
    await firefox.openTab(`${server.baseUrl}${page}`);
    const raw = await firefox.evaluate(extensionPage, `(async () => {
      const send = (message) => browser.runtime.sendMessage(message);
      // Шаблоны \`tabs.query({ url })\` в Firefox не понимают порт: ищем вручную.
      const tabs = await browser.tabs.query({});
      const tabId = tabs.find((tab) => tab.url === ${JSON.stringify(`${server.baseUrl}${page}`)})?.id;
      let candidate;
      for (let attempt = 0; attempt < 80 && !candidate; attempt += 1) {
        const state = await send({ type: 'GET_STATE', tabId });
        candidate = (state.session?.candidates || []).find((item) => (item.url || '').includes('/flaky/file.mp4') && !item.archived);
        if (!candidate) await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (!candidate) return JSON.stringify({ state: 'no-candidate', diagnostics: [] });
      const started = await send({ type: 'DOWNLOAD_DIRECT', tabId, candidateId: candidate.id });
      let task = started.task;
      let session;
      for (let attempt = 0; attempt < 300; attempt += 1) {
        const state = await send({ type: 'GET_STATE', tabId });
        session = state.session;
        task = session?.downloads?.find((item) => item.id === started.task?.id) || task;
        if (['failed', 'completed', 'unsupported', 'cancelled'].includes(task?.state)) break;
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      return JSON.stringify({ state: task?.state, error: task?.error, action: task?.action, diagnostics: session?.diagnostics || [] });
    })()`);
    return JSON.parse(raw) as TaskView;
  }
});
