import { describe, expect, it } from 'vitest';
import { startFixtureServer, type FixtureServer } from '../../fixtures/server';
import { readWholeFile } from '../../extension/src/background/whole-file';
import { assembleHls } from '../../extension/src/discovery/hls-assemble';
import { chunkPlan } from '../../extension/src/background/segmented-download';
import { nextLimit } from '../../extension/src/common/concurrency';

/**
 * Замер «до/после» на воспроизводимом медленном источнике.
 *
 * На localhost без задержек параллельность ничего не доказывает, поэтому
 * фикстурный сервер умеет отдавать файл с задержкой (`latency`) и с потолком
 * скорости на одно соединение (`rate`). Здесь мы честно сравниваем:
 * - «до»: один запрос на весь файл (как было в `readWholeFile` до правки);
 * - «после»: загрузка диапазонами по несколько соединений.
 *
 * Тест держит порог с запасом, чтобы не мигать на слабой машине, но
 * фиксирует регрессию: если вернуть последовательную загрузку, он упадёт.
 */

const LATENCY_MS = 50;
const SIZE = 4 * 1024 * 1024;
const RATE = 2 * 1024 * 1024;

/**
 * Точная модель прежнего `writeOrdered`: жёсткий пул из N воркеров, и каждый
 * воркер после скачивания своего сегмента ждёт общую цепочку записи
 * (`await drain()`), поэтому фактически работал один-два потока.
 *
 * Возвращает пик одновременных запросов на клиенте — это и есть ответ на
 * «почему казалось, что качается 3 файла».
 */
async function legacyAssemble(urls: string[], concurrency: number): Promise<{ peak: number; bytes: number }> {
  const slots: Array<Uint8Array | undefined> = new Array(urls.length);
  let cursor = 0;
  let chain: Promise<void> = Promise.resolve();
  let active = 0;
  let peak = 0;
  let bytes = 0;
  const drain = async (): Promise<void> => {
    while (cursor < urls.length && slots[cursor]) {
      slots[cursor] = undefined;
      cursor += 1;
    }
  };
  let next = 0;
  const lane = async (): Promise<void> => {
    for (;;) {
      const index = next;
      if (index >= urls.length) return;
      next += 1;
      active += 1;
      peak = Math.max(peak, active);
      const response = await fetch(urls[index]!);
      const body = new Uint8Array(await response.arrayBuffer());
      active -= 1;
      bytes += body.byteLength;
      slots[index] = body;
      chain = chain.then(drain);
      await chain;
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => lane()));
  await chain;
  return { peak, bytes };
}

/**
 * Прежний путь `readWholeFile` как он был: сначала проверочный запрос
 * `bytes=0-31`, его тело выбрасывается, потом файл качается целиком одним
 * соединением. Именно это видел пользователь: два запроса и вся задержка на
 * одном потоке.
 */
async function legacyDownload(url: string): Promise<{ bytes: Uint8Array; requests: number }> {
  let requests = 0;
  const probe = await fetch(url, { headers: { Range: 'bytes=0-31' } });
  requests += 1;
  await probe.arrayBuffer();
  const response = await fetch(url);
  requests += 1;
  const bytes = new Uint8Array(await response.arrayBuffer());
  return { bytes, requests };
}

describe('замер скорости загрузки файла', () => {
  it('параллельные диапазоны быстрее прежнего «проба + одно соединение»', async () => {
    const server = await startFixtureServer(0);
    try {
      const url = `${server.baseUrl}/slow/file?size=${SIZE}&latency=${LATENCY_MS}&rate=${RATE}`;
      await reset(server);

      const before = await timing(() => legacyDownload(url));
      const beforeStats = await stats(server);
      await reset(server);

      const parallel = await measure(() => readWholeFile(url, { connections: 6, expectedBytes: SIZE, chunkSize: 512 * 1024 }));
      const parallelStats = await stats(server);

      const speedup = before.ms / parallel.ms;
      console.log(
        `[загрузка файла] до: ${Math.round(before.ms)} мс, запросов ${beforeStats.requests} `
        + `(пик ${beforeStats.peakConcurrent}); `
        + `после: ${Math.round(parallel.ms)} мс, запросов ${parallelStats.requests}, `
        + `пик на сервере ${parallelStats.peakConcurrent}, байт с сервера ${parallelStats.bytes} (размер файла ${SIZE}); `
        + `ускорение ${speedup.toFixed(2)}×`,
      );

      expect(before.value.bytes.byteLength).toBe(SIZE);
      expect(parallel.bytes).toBe(SIZE);
      // Прежний путь скачивал больше: 32 байта пробы плюс весь файл.
      expect(beforeStats.bytes).toBeGreaterThan(SIZE);
      // Новый путь не читает один и тот же диапазон дважды.
      expect(parallelStats.bytes).toBe(SIZE);
      expect(parallelStats.peakConcurrent).toBeGreaterThan(1);
      expect(parallelStats.requests).toBeGreaterThan(1);
      expect(speedup).toBeGreaterThan(1.5);
    } finally {
      await server.close();
    }
  });

  it('HLS: адаптивное окно сегментов быстрее последовательного обхода', async () => {
    const server = await startFixtureServer(0);
    try {
      const playlist = `${server.baseUrl}/slow/hls/index.m3u8?segments=40&segSize=131072&latency=${LATENCY_MS}&rate=${RATE}`;
      await reset(server);

      const text = await (await fetch(playlist)).text();
      const urls = text.split('\n').filter((line) => line && !line.startsWith('#')).map((line) => new URL(line, server.baseUrl).href);
      await reset(server);
      const sequential = await timing(async () => {
        for (const url of urls) await fetch(url).then((response) => response.arrayBuffer());
      });
      await reset(server);

      // Модель прежнего кода: жёсткий пул из 4 воркеров, каждый воркер после
      // своего сегмента ждёт общую цепочку записи (`await drain()`).
      const legacy = await timing(() => legacyAssemble(urls, 4));
      await reset(server);

      const parallel = await timing(() => assembleHls(playlist, { segmentConcurrency: 8 }));
      const parallelStats = await stats(server);
      const vsSequential = sequential.ms / parallel.ms;
      const vsLegacy = legacy.ms / parallel.ms;
      console.log(
        `[HLS ${urls.length} сегментов] по одному: ${Math.round(sequential.ms)} мс; `
        + `прежний жёсткий пул из 4: ${Math.round(legacy.ms)} мс (пик на клиенте ${legacy.value.peak}); `
        + `после (окно из 8): ${Math.round(parallel.ms)} мс (пик ${parallel.value.peakConcurrency}); `
        + `ускорение к одному потоку ${vsSequential.toFixed(2)}×, к прежнему пулу ${vsLegacy.toFixed(2)}×`,
      );

      expect(urls.length).toBe(40);
      expect(parallel.value.size).toBe(40 * 131072);
      // Последовательный обход платит задержку на каждый сегмент.
      expect(vsSequential).toBeGreaterThan(2.5);
      // Параллельность сегментов теперь ограничена окном, а не ожиданием записи.
      expect(parallel.value.peakConcurrency).toBeGreaterThan(legacy.value.peak);
      expect(parallel.value.peakConcurrency).toBeLessThanOrEqual(8);
      expect(parallelStats.requests).toBeGreaterThanOrEqual(40);
    } finally {
      await server.close();
    }
  });

  it('без Range сервер отдаёт файл одним соединением и не теряет байты', async () => {
    const server = await startFixtureServer(0);
    try {
      const url = `${server.baseUrl}/slow/file?size=${SIZE}&latency=10&rate=0&ranges=0`;
      await reset(server);
      const file = await readWholeFile(url, { connections: 8, expectedBytes: SIZE });
      const counters = await stats(server);
      expect(file.bytes.byteLength).toBe(SIZE);
      expect(file.report.ranged).toBe(false);
      expect(counters.requests).toBe(1);
      expect(counters.ranged).toBe(0);
    } finally {
      await server.close();
    }
  });

  it('докачивает файл открытыми диапазонами, если сервер не назвал полный размер', async () => {
    const server = await startFixtureServer(0);
    try {
      const size = 700 * 1024;
      const url = `${server.baseUrl}/slow/file?size=${size}&latency=5&rate=0&total=0`;
      await reset(server);
      const file = await readWholeFile(url, { connections: 4 });
      const counters = await stats(server);
      expect(file.bytes.byteLength).toBe(size);
      // Полный размер сервер скрывал: клиент шёл открытыми запросами до 416.
      expect(counters.requests).toBeGreaterThan(1);
      expect(counters.bytes).toBe(size);
    } finally {
      await server.close();
    }
  });

  it('нарезка на куски покрывает файл без дыр и перекрытий', () => {
    for (const total of [1, 1024, 1_000_000, 24 * 1024 * 1024, 500 * 1024 * 1024]) {
      for (const connections of [1, 4, 6, 16]) {
        const plan = chunkPlan(total, connections);
        expect(plan[0]?.start).toBe(0);
        expect(plan.at(-1)?.end).toBe(total - 1);
        for (let index = 1; index < plan.length; index += 1) {
          expect(plan[index]!.start).toBe(plan[index - 1]!.end + 1);
        }
      }
    }
  });

  it('адаптивная конкурентность растёт медленно и падает вдвое', () => {
    const bounds = { min: 1, max: 8 };
    let state = { limit: 4, streak: 0 };
    for (let index = 0; index < 8; index += 1) state = nextLimit(state, 'ok', bounds);
    expect(state.limit).toBe(5);
    expect(nextLimit(state, 'error', bounds).limit).toBe(2);
    expect(nextLimit({ limit: 1, streak: 0 }, 'error', bounds).limit).toBe(1);
    expect(nextLimit({ limit: 8, streak: 99 }, 'ok', bounds).limit).toBe(8);
  });
});

async function measure<T>(job: () => Promise<T>): Promise<{ ms: number; bytes: number }> {
  const started = performance.now();
  const value = await job();
  const ms = performance.now() - started;
  const record = value as { size?: number; total?: number; bytes?: Uint8Array };
  const bytes = record.size ?? record.total ?? record.bytes?.byteLength ?? 0;
  return { ms, bytes };
}

async function timing<T>(job: () => Promise<T>): Promise<{ ms: number; value: T }> {
  const started = performance.now();
  const value = await job();
  return { ms: performance.now() - started, value };
}

async function reset(server: FixtureServer): Promise<void> {
  await fetch(`${server.baseUrl}/slow/reset`);
}

async function stats(server: FixtureServer): Promise<{ requests: number; ranged: number; bytes: number; peakConcurrent: number }> {
  return await (await fetch(`${server.baseUrl}/slow/stats`)).json() as { requests: number; ranged: number; bytes: number; peakConcurrent: number };
}
