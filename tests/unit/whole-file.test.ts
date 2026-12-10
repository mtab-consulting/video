import { describe, expect, it } from 'vitest';
import { isShortFile, readWholeFile, WholeFileError } from '../../extension/src/background/whole-file';

describe('целый файл', () => {
  it('считает коротким кусок, который заметно меньше ролика', () => {
    expect(isShortFile(8 * 1024 * 1024, 80 * 1024 * 1024)).toBe(true);
    expect(isShortFile(80 * 1024 * 1024, 80 * 1024 * 1024)).toBe(false);
    expect(isShortFile(0, 80 * 1024 * 1024)).toBe(true);
  });

  it('дочитывает файл, если первый ответ короче запрошенного диапазона', async () => {
    const calls: string[] = [];
    const data = pattern(20_000);
    const fetchImpl: typeof fetch = async (_input, init) => {
      const range = new Headers(init?.headers).get('range') ?? '';
      calls.push(range);
      const parsed = /^bytes=(\d+)-(\d*)$/.exec(range);
      const start = parsed ? Number(parsed[1]) : 0;
      const end = parsed?.[2] ? Math.min(Number(parsed[2]), data.byteLength - 1) : data.byteLength - 1;
      // Первый ответ намеренно короче: сервер отдаёт только 100 байт.
      const realEnd = calls.length === 1 ? Math.min(start + 99, end) : end;
      return new Response(data.slice(start, realEnd + 1), {
        status: 206,
        headers: {
          'content-range': `bytes ${start}-${realEnd}/${data.byteLength}`,
          'content-length': String(realEnd - start + 1),
          'accept-ranges': 'bytes',
          'content-type': 'video/mp4',
        },
      });
    };
    const file = await readWholeFile('https://cdn.test/a.mp4', { fetchImpl, expectedBytes: 20_000 });
    expect(file.bytes.byteLength).toBe(20_000);
    expect([...file.bytes]).toEqual([...data]);
    expect(file.report.ranged).toBe(true);
    expect(file.report.requests).toBeGreaterThan(1);
  });

  it('не считает оборванный ответ готовым роликом', async () => {
    const fetchImpl: typeof fetch = async () => new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { 'content-length': '3' },
    });
    await expect(readWholeFile('https://cdn.test/a.mp4', { fetchImpl, expectedBytes: 80_000 })).rejects.toBeInstanceOf(WholeFileError);
  });

  it('качает диапазонами: запросов больше одного, соединения открываются параллельно', async () => {
    const data = pattern(1024 * 1024);
    const inFlight = { now: 0, peak: 0 };
    const ranges: string[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      const range = new Headers(init?.headers).get('range') ?? '';
      ranges.push(range);
      inFlight.now += 1;
      inFlight.peak = Math.max(inFlight.peak, inFlight.now);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight.now -= 1;
      const parsed = /^bytes=(\d+)-(\d+)$/.exec(range);
      if (!parsed) return new Response('bad range', { status: 400 });
      const start = Number(parsed[1]);
      const end = Math.min(Number(parsed[2]), data.byteLength - 1);
      return new Response(data.slice(start, end + 1), {
        status: 206,
        headers: {
          'content-range': `bytes ${start}-${end}/${data.byteLength}`,
          'content-length': String(end - start + 1),
          'accept-ranges': 'bytes',
          'content-type': 'video/mp4',
        },
      });
    };
    const file = await readWholeFile('https://cdn.test/a.mp4', {
      fetchImpl,
      expectedBytes: data.byteLength,
      connections: 4,
      chunkSize: 64 * 1024,
    });
    expect([...file.bytes.subarray(0, 8)]).toEqual([...data.subarray(0, 8)]);
    expect([...file.bytes.subarray(-8)]).toEqual([...data.subarray(-8)]);
    expect(file.bytes.byteLength).toBe(data.byteLength);
    expect(inFlight.peak).toBeGreaterThan(1);
    expect(file.report.peakConnections).toBeGreaterThan(1);
  });

  it('откатывается на одно соединение, если сервер игнорирует Range', async () => {
    const data = pattern(300_000);
    let requests = 0;
    const fetchImpl: typeof fetch = async () => {
      requests += 1;
      return new Response(new Blob([new Uint8Array(data)]), {
        status: 200,
        headers: { 'content-length': String(data.byteLength), 'content-type': 'video/mp4' },
      });
    };
    const file = await readWholeFile('https://cdn.test/a.mp4', { fetchImpl, connections: 6 });
    expect(file.bytes.byteLength).toBe(data.byteLength);
    expect(requests).toBe(1);
    expect(file.report.ranged).toBe(false);
    expect(file.report.peakConnections).toBe(1);
  });

  it('повторяет 503 с экспоненциальной паузой и не повторяет 403', async () => {
    const data = pattern(40_000);
    let attempts = 0;
    const fetchImpl: typeof fetch = async (_input, init) => {
      attempts += 1;
      const range = new Headers(init?.headers).get('range') ?? '';
      const parsed = /^bytes=(\d+)-(\d+)$/.exec(range);
      const start = parsed ? Number(parsed[1]) : 0;
      const end = parsed ? Math.min(Number(parsed[2]), data.byteLength - 1) : data.byteLength - 1;
      if (attempts === 1) return new Response('busy', { status: 503, headers: { 'retry-after': '0' } });
      return new Response(data.slice(start, end + 1), {
        status: 206,
        headers: {
          'content-range': `bytes ${start}-${end}/${data.byteLength}`,
          'content-length': String(end - start + 1),
          'accept-ranges': 'bytes',
          'content-type': 'video/mp4',
        },
      });
    };
    const file = await readWholeFile('https://cdn.test/a.mp4', { fetchImpl, expectedBytes: data.byteLength });
    expect(file.bytes.byteLength).toBe(data.byteLength);
    expect(attempts).toBe(2);

    let denied = 0;
    const deny: typeof fetch = async () => {
      denied += 1;
      return new Response('denied', { status: 403 });
    };
    await expect(readWholeFile('https://cdn.test/b.mp4', { fetchImpl: deny })).rejects.toThrow(/403/);
    expect(denied).toBe(1);
  });

  it('отмена прерывает загрузку и не оставляет висящих запросов', async () => {
    const controller = new AbortController();
    let opened = 0;
    const fetchImpl: typeof fetch = async (_input, init) => {
      opened += 1;
      const signal = init?.signal as AbortSignal | undefined;
      const data = new Uint8Array(64);
      return new Promise<Response>((_resolve, reject) => {
        const timer = setTimeout(() => {
          _resolve(new Response(data, {
            status: 206,
            headers: {
              'content-range': 'bytes 0-63/1048576',
              'content-length': '64',
              'accept-ranges': 'bytes',
              'content-type': 'video/mp4',
            },
          }));
        }, 5_000);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new DOMException('aborted', 'AbortError'));
        }, { once: true });
      });
    };
    const pending = readWholeFile('https://cdn.test/slow.mp4', { fetchImpl, signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toBeInstanceOf(WholeFileError);
    expect(opened).toBeGreaterThanOrEqual(1);
  });
});

function pattern(size: number): Uint8Array {
  const out = new Uint8Array(size);
  for (let index = 0; index < size; index += 1) out[index] = index % 251;
  return out;
}
