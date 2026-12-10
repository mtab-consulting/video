import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * Дефект 1: в Chrome прямая загрузка может идти в offscreen-документе.
 * Session storage там нет, поэтому диагностика «сервер не поддерживает Range»
 * доезжала до карточки только как `action` — или не доезжала вовсе, и
 * пользователь видел чистый успех.
 *
 * Тест гоняет настоящий обработчик `OFFSCREEN_SAVE` из `offscreen.ts`: он
 * получает сервер без `Range`, возвращает ответ вместе с признаком `ranged`,
 * и этот ответ переносится в задачу как предупреждение, не трогая ни состояние
 * «сохранено», ни текст ошибки.
 */

const bridge = vi.hoisted(() => ({
  handler: undefined as
    | ((message: unknown, sender: unknown, respond: (value: Record<string, unknown>) => void) => unknown)
    | undefined,
  sent: [] as unknown[],
}));

vi.mock('webextension-polyfill', () => ({
  default: {
    runtime: {
      onMessage: {
        addListener: (fn: unknown) => {
          bridge.handler = fn as typeof bridge.handler;
        },
      },
      sendMessage: async (message: unknown) => {
        bridge.sent.push(message);
        return { ok: true };
      },
    },
  },
}));

afterEach(() => {
  vi.unstubAllGlobals();
  bridge.sent.length = 0;
});

describe('offscreen-путь отдаёт предупреждение, а не ошибку', () => {
  it('сервер без Range: ответ несёт ranged=false, задача получает warning', async () => {
    const payload = new Uint8Array(4096).fill(7);
    const fetchImpl = vi.fn(async () => new Response(payload, {
      status: 200,
      headers: { 'content-length': String(payload.byteLength), 'content-type': 'video/mp4' },
    }));
    vi.stubGlobal('fetch', fetchImpl);

    const { applySaveStatus, RANGE_FALLBACK_WARNING } = await import('../../extension/src/common/download-status');
    await import('../../extension/src/background/offscreen');
    const handler = bridge.handler;
    expect(typeof handler).toBe('function');

    const result = await new Promise<Record<string, unknown>>((resolve) => {
      const pending = handler!(
        { type: 'OFFSCREEN_SAVE', url: 'https://cdn.test/no-range.mp4', taskId: 'task-1', tabId: 7, filename: 'Видео' },
        {},
        resolve,
      );
      // Обработчик асинхронный: `true` значит «ответ придёт позже».
      expect(pending).toBe(true);
    });

    expect(result.ok).toBe(true);
    expect(result.ranged).toBe(false);
    expect(result.warning).toBe(RANGE_FALLBACK_WARNING);
    expect(typeof result.objectUrl).toBe('string');

    // Задача, которую service worker завёл заранее: файл сохранился целиком.
    const task: { state: string; error?: string; action?: string; warning?: string } = {
      state: 'completed',
      error: undefined,
      action: 'Качаем файл.',
    };
    applySaveStatus(task, result as { ok?: boolean; ranged?: boolean; warning?: string });

    expect(task.warning).toBe(RANGE_FALLBACK_WARNING);
    expect(task.error).toBeUndefined();
    expect(task.state).toBe('completed');
  });

  it('сервер с Range: предупреждения нет и старое замечание снимается', async () => {
    const payload = new Uint8Array(2048).fill(3);
    const total = payload.byteLength;
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const range = new Headers(init?.headers).get('range') ?? '';
      const parsed = /^bytes=(\d+)-(\d+)$/.exec(range);
      if (!parsed) {
        return new Response('bad range', { status: 400 });
      }
      const start = Number(parsed[1]);
      const end = Math.min(Number(parsed[2]), total - 1);
      return new Response(payload.slice(start, end + 1), {
        status: 206,
        headers: {
          'content-range': `bytes ${start}-${end}/${total}`,
          'content-length': String(end - start + 1),
          'accept-ranges': 'bytes',
          'content-type': 'video/mp4',
        },
      });
    });
    vi.stubGlobal('fetch', fetchImpl);

    const { applySaveStatus } = await import('../../extension/src/common/download-status');
    const handler = bridge.handler!;
    const result = await new Promise<Record<string, unknown>>((resolve) => {
      handler(
        {
          type: 'OFFSCREEN_SAVE',
          url: 'https://cdn.test/ranged.mp4',
          taskId: 'task-2',
          tabId: 7,
          filename: 'Видео',
          expectedBytes: total,
        },
        {},
        resolve,
      );
    });

    expect(result.ok).toBe(true);
    expect(result.ranged).toBe(true);
    expect(result.warning).toBeUndefined();

    const task: { state: string; warning?: string } = { state: 'completed', warning: 'старое замечание' };
    applySaveStatus(task, result as { ok?: boolean; ranged?: boolean; warning?: string });
    expect(task.warning).toBeUndefined();
  });
});
