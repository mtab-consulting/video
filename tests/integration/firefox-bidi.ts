import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Минимальный клиент WebDriver BiDi для настоящего Firefox. Playwright-сборка
 * Firefox не ставит расширения, поэтому Firefox-путь проверяется так:
 * `webExtension.install` ставит временное дополнение, а вкладка расширения
 * открывается из chrome-контекста (нужен `MOZ_REMOTE_ALLOW_SYSTEM_ACCESS`).
 */
export const EXTENSION_ID = 'universal-video-detector@local';
export const EXTENSION_UUID = '7d6a1d9e-0b8c-4b7e-9a51-3d2f0c1e9a01';

export type Firefox = {
  send: <T = Record<string, unknown>>(method: string, params?: Record<string, unknown>) => Promise<T>;
  evaluate: (context: string, expression: string) => Promise<string>;
  openTab: (url: string) => Promise<string>;
  openExtensionPage: (page: string) => Promise<string>;
  close: () => Promise<void>;
};

export async function launchFirefox(binary: string, downloads: string): Promise<Firefox> {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'uvd-firefox-'));
  const prefs: Record<string, string | number | boolean> = {
    'extensions.webextensions.uuids': JSON.stringify({ [EXTENSION_ID]: EXTENSION_UUID }),
    'browser.download.folderList': 2,
    'browser.download.dir': downloads,
    'browser.download.useDownloadDir': true,
    'browser.download.always_ask_before_handling_new_types': false,
    'browser.shell.checkDefaultBrowser': false,
    'browser.aboutwelcome.enabled': false,
    'datareporting.policy.dataSubmissionEnabled': false,
  };
  fs.writeFileSync(
    path.join(profile, 'user.js'),
    Object.entries(prefs).map(([key, value]) => `user_pref(${JSON.stringify(key)}, ${JSON.stringify(value)});`).join('\n'),
  );
  const child = spawn(binary, ['--headless', '--no-remote', '--profile', profile, '--remote-debugging-port', '0'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' },
  });
  const endpoint = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Firefox не открыл WebDriver BiDi за 30 с')), 30_000);
    const onData = (chunk: Buffer): void => {
      const match = /WebDriver BiDi listening on (ws:\/\/\S+)/.exec(chunk.toString());
      if (!match) return;
      clearTimeout(timer);
      resolve(match[1]!);
    };
    child.stderr?.on('data', onData);
    child.stdout?.on('data', onData);
    child.once('exit', (code) => reject(new Error(`Firefox завершился с кодом ${code}`)));
  });
  const socket = new WebSocket(`${endpoint}/session`);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  let nextId = 0;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data)) as { id?: number; type: string; result?: unknown; error?: string; message?: string };
    if (message.id == null) return;
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.type === 'error') waiter.reject(new Error(`${message.error}: ${message.message}`));
    else waiter.resolve(message.result);
  };
  const send = <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => new Promise<T>((resolve, reject) => {
    nextId += 1;
    pending.set(nextId, { resolve: resolve as (value: unknown) => void, reject });
    socket.send(JSON.stringify({ id: nextId, method, params }));
  });
  await send('session.new', { capabilities: {} });

  const evaluate = async (context: string, expression: string): Promise<string> => {
    const result = await send<{ type: string; result?: { type: string; value?: unknown }; exceptionDetails?: { text: string } }>('script.evaluate', {
      expression,
      target: { context },
      awaitPromise: true,
      resultOwnership: 'none',
    });
    if (result.type === 'exception') throw new Error(result.exceptionDetails?.text || 'ошибка в странице');
    return String(result.result?.value ?? '');
  };
  const openTab = async (url: string): Promise<string> => {
    const { context } = await send<{ context: string }>('browsingContext.create', { type: 'tab' });
    await send('browsingContext.navigate', { context, url, wait: 'complete' });
    return context;
  };
  const openExtensionPage = async (page: string): Promise<string> => {
    const url = `moz-extension://${EXTENSION_UUID}/${page}`;
    const tree = await send<{ contexts: Array<{ context: string }> }>('browsingContext.getTree', { 'moz:scope': 'chrome' });
    await evaluate(
      tree.contexts[0]!.context,
      `gBrowser.selectedTab = gBrowser.addTab(${JSON.stringify(url)}, { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() }); 'ok'`,
    );
    for (let attempt = 0; attempt < 50; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      const content = await send<{ contexts: Array<{ context: string; url: string }> }>('browsingContext.getTree', {});
      const found = content.contexts.find((item) => item.url === url);
      if (found) return found.context;
    }
    throw new Error(`Не открылась страница расширения ${url}`);
  };
  return {
    send,
    evaluate,
    openTab,
    openExtensionPage,
    close: async () => {
      await send('browser.close').catch(() => undefined);
      socket.close();
      killQuietly(child);
      fs.rmSync(profile, { recursive: true, force: true });
    },
  };
}

function killQuietly(child: ChildProcess): void {
  try {
    child.kill('SIGKILL');
  } catch {
    /* уже завершён */
  }
}
