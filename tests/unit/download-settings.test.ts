import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DOWNLOAD_SETTINGS,
  DOWNLOAD_LIMITS,
  downloadTuningHint,
  normalizeConnections,
  normalizeDownloadSettings,
  normalizeFilesAtOnce,
} from '../../extension/src/common/download-settings';
import { DownloadQueue, QueueDropped } from '../../extension/src/background/download-queue';
import { AdaptiveLimiter, clampConcurrency, nextLimit } from '../../extension/src/common/concurrency';
import { chunkPlan } from '../../extension/src/background/segmented-download';
import { backoffDelay, credentialsFor, parseContentRange, retryDelay, RETRY_STATUS } from '../../extension/src/background/http';

describe('настройки скорости', () => {
  it('по умолчанию разумные значения, а не максимум', () => {
    expect(DEFAULT_DOWNLOAD_SETTINGS.connectionsPerFile).toBe(6);
    expect(DEFAULT_DOWNLOAD_SETTINGS.filesAtOnce).toBe(2);
  });

  it('обрезает значения вне диапазона и чинит мусор', () => {
    expect(normalizeConnections(0)).toBe(DOWNLOAD_LIMITS.connectionsMin);
    expect(normalizeConnections(999)).toBe(DOWNLOAD_LIMITS.connectionsMax);
    expect(normalizeConnections('8')).toBe(8);
    expect(normalizeConnections('abc')).toBe(DOWNLOAD_LIMITS.connectionsDefault);
    expect(normalizeConnections(3.6)).toBe(4);
    expect(normalizeFilesAtOnce(-4)).toBe(DOWNLOAD_LIMITS.filesMin);
    expect(normalizeFilesAtOnce(10)).toBe(DOWNLOAD_LIMITS.filesMax);
  });

  it('нормализует целый объект, даже если в хранилище пусто', () => {
    expect(normalizeDownloadSettings(undefined)).toEqual(DEFAULT_DOWNLOAD_SETTINGS);
    expect(normalizeDownloadSettings({ connectionsPerFile: 40, filesAtOnce: 0 })).toEqual({
      connectionsPerFile: DOWNLOAD_LIMITS.connectionsMax,
      filesAtOnce: DOWNLOAD_LIMITS.filesMin,
    });
  });

  it('подсказка предупреждает, что больше не всегда быстрее', () => {
    expect(downloadTuningHint({ connectionsPerFile: 14, filesAtOnce: 2 })).toContain('Очень много');
    expect(downloadTuningHint({ connectionsPerFile: 16, filesAtOnce: 4 })).toContain('Очень много');
    expect(downloadTuningHint({ connectionsPerFile: 1, filesAtOnce: 1 })).toContain('Мало соединений');
    expect(downloadTuningHint({ connectionsPerFile: 6, filesAtOnce: 2 })).toContain('не всегда быстрее');
  });
});

describe('очередь загрузок', () => {
  it('держит предел одновременно запущенных задач', async () => {
    const queue = new DownloadQueue(2);
    let running = 0;
    let peak = 0;
    const gate = new Map<number, () => void>();
    const jobs = Array.from({ length: 5 }, (_, index) => queue.run({
      key: `job-${index}`,
      run: () => new Promise<number>((resolve) => {
        running += 1;
        peak = Math.max(peak, running);
        gate.set(index, () => {
          running -= 1;
          resolve(index);
        });
      }),
    }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(queue.active).toBe(2);
    expect(queue.waiting).toBe(3);
    gate.get(0)?.();
    gate.get(1)?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(queue.active).toBe(2);
    for (let index = 2; index < 5; index += 1) {
      gate.get(index)?.();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await Promise.all(jobs);
    expect(peak).toBe(2);
    expect(queue.active).toBe(0);
  });

  it('снятая задача не запускается и сообщает об этом', async () => {
    const queue = new DownloadQueue(1);
    let started = 0;
    const first = queue.run({ key: 'a', run: async () => { started += 1; return 'first'; } });
    const second = queue.run({ key: 'b', run: async () => { started += 1; return 'second'; } });
    expect(queue.cancel('b')).toBe(true);
    expect(queue.isWaiting('b')).toBe(false);
    await expect(second).rejects.toBeInstanceOf(QueueDropped);
    await first;
    expect(started).toBe(1);
  });

  it('поднятый предел сразу запускает ожидающие задачи', async () => {
    const queue = new DownloadQueue(1);
    const releases: Array<() => void> = [];
    const jobs = Array.from({ length: 3 }, (_, index) => queue.run({
      key: `k${index}`,
      run: () => new Promise<void>((resolve) => releases.push(resolve)),
    }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(queue.active).toBe(1);
    queue.setLimit(3);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(queue.active).toBe(3);
    for (const release of releases) release();
    await Promise.all(jobs);
  });

  it('сообщает, когда задача действительно вышла из очереди', async () => {
    const queue = new DownloadQueue(1);
    const started: string[] = [];
    const releases: Array<() => void> = [];
    const first = queue.run({
      key: 'a',
      run: () => new Promise<void>((resolve) => releases.push(resolve)),
      onStart: () => started.push('a'),
    });
    const second = queue.run({
      key: 'b',
      run: () => new Promise<void>((resolve) => releases.push(resolve)),
      onStart: () => started.push('b'),
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    // Задача в очереди ещё не стартовала: карточка должна показывать очередь.
    expect(started).toEqual(['a']);
    expect(queue.canStartNow).toBe(false);
    releases[0]?.();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(started).toEqual(['a', 'b']);
    releases[1]?.();
    await Promise.all([first, second]);
  });
});

describe('адаптивная конкурентность', () => {
  it('не выходит за границы и снижается при ошибке', () => {
    expect(clampConcurrency(0, { min: 1, max: 8 })).toBe(1);
    expect(clampConcurrency(50, { min: 1, max: 8 })).toBe(8);
    expect(clampConcurrency(Number.NaN, { min: 3, max: 8 })).toBe(3);
    expect(nextLimit({ limit: 6, streak: 0 }, 'error', { min: 1, max: 8 }).limit).toBe(3);
  });

  it('лимитер никогда не держит больше предела в работе', async () => {
    const limiter = new AdaptiveLimiter({ min: 1, max: 3, start: 2 });
    let active = 0;
    let peak = 0;
    await Promise.all(Array.from({ length: 12 }, () => limiter.run(async () => {
      active += 1;
      peak = Math.max(peak, active);
      limiter.note('ok');
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
    })));
    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThan(1);
  });
});

describe('разбиение файла на куски', () => {
  it('куски не перекрываются и покрывают файл целиком', () => {
    const plan = chunkPlan(10 * 1024 * 1024, 6);
    expect(plan[0]!.start).toBe(0);
    expect(plan.at(-1)!.end).toBe(10 * 1024 * 1024 - 1);
    for (let index = 1; index < plan.length; index += 1) {
      expect(plan[index]!.start).toBe(plan[index - 1]!.end + 1);
    }
    expect(plan.length).toBeGreaterThan(1);
  });

  it('куски не мельче минимума и не крупнее максимума', () => {
    const small = chunkPlan(200_000, 4);
    expect(small).toEqual([{ start: 0, end: 199_999 }]);
    const huge = chunkPlan(900 * 1024 * 1024, 4);
    expect(huge[0]!.end - huge[0]!.start + 1).toBeLessThanOrEqual(8 * 1024 * 1024);
  });

  it('пустой файл не даёт кусков', () => {
    expect(chunkPlan(0, 4)).toEqual([]);
  });
});

describe('HTTP-слой загрузок', () => {
  it('повторяет только сетевые ошибки и 5xx', () => {
    for (const status of [408, 425, 429, 500, 502, 503, 504]) expect(RETRY_STATUS.has(status)).toBe(true);
    for (const status of [400, 401, 403, 404, 410, 416]) expect(RETRY_STATUS.has(status)).toBe(false);
  });

  it('backoff растёт экспоненциально и упирается в потолок', () => {
    expect(backoffDelay(1)).toBe(200);
    expect(backoffDelay(2)).toBe(400);
    expect(backoffDelay(3)).toBe(800);
    expect(backoffDelay(30)).toBe(8000);
  });

  it('учитывает Retry-After в секундах и в дате', () => {
    expect(retryDelay('2', 100)).toBe(2000);
    expect(retryDelay('0', 100)).toBe(0);
    expect(retryDelay('999', 100)).toBe(8000);
    const soon = new Date(Date.now() + 3_000).toUTCString();
    const parsed = retryDelay(soon, 500);
    expect(parsed).toBeGreaterThan(0);
    expect(parsed).toBeLessThanOrEqual(8000);
  });

  it('cookie уходят только на свой origin страницы', () => {
    expect(credentialsFor('https://cdn.example.com/a.mp4', 'https://cdn.example.com/page')).toBe('include');
    expect(credentialsFor('https://cdn.other.com/a.mp4', 'https://site.example.com/page')).toBe('omit');
    expect(credentialsFor('https://cdn.example.com/a.mp4', undefined)).toBe('omit');
  });

  it('разбирает Content-Range', () => {
    expect(parseContentRange('bytes 0-99/20000')).toEqual({ start: 0, end: 99, total: 20_000 });
    expect(parseContentRange('bytes 100-199/*')).toEqual({ start: 100, end: 199, total: undefined });
    expect(parseContentRange('nonsense')).toBeUndefined();
  });
});
