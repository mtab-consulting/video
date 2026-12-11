import { describe, expect, it } from 'vitest';
import { fetchMediaResponse, networkBackoffDelay, type RetryInfo } from '../../extension/src/background/http';
import { downloadSegmented } from '../../extension/src/background/segmented-download';
import { hiddenResponseFailure, isNetworkReject, networkFailure, WholeFileError } from '../../extension/src/common/download-errors';
import { permissionDiagnostic } from '../../extension/src/common/diagnostics';
import { assembleHls } from '../../extension/src/discovery/hls-assemble';

/**
 * Firefox отдаёт любой срыв запроса одной фразой «NetworkError when attempting
 * to fetch resource.»: оборванный сокет, молчащий сервер и отказ без
 * CORS-заголовков выглядят одинаково. Здесь — что загрузка с этим делает.
 */
const NETWORK_ERROR = 'NetworkError when attempting to fetch resource.';

describe('повторы после сетевого срыва', () => {
  it('повторяет reject fetch с растущей паузой и отдаёт ответ', async () => {
    let calls = 0;
    const retries: RetryInfo[] = [];
    const response = await fetchMediaResponse('https://cdn.test/a.mp4', {
      networkRetryBaseMs: 5,
      onRetry: (info) => retries.push(info),
      fetchImpl: async () => {
        calls += 1;
        if (calls < 3) throw new TypeError(NETWORK_ERROR);
        return new Response('ok', { status: 200 });
      },
    });
    expect(response.status).toBe(200);
    expect(calls).toBe(3);
    expect(retries.map((item) => item.delayMs)).toEqual([5, 10]);
    expect(retries[0]?.error).toBe(NETWORK_ERROR);
  });

  it('по умолчанию ждёт после срыва дольше, чем после 503: 0,5 → 1 → 2 с', () => {
    expect([1, 2, 3, 4].map((attempt) => networkBackoffDelay(attempt))).toEqual([500, 1000, 2000, 4000]);
    expect(networkBackoffDelay(10)).toBe(8000);
  });

  it('после всех попыток даёт понятную ошибку с доменом и причиной браузера', async () => {
    let calls = 0;
    const error = await fetchMediaResponse('https://cdn.test/a.mp4', {
      networkRetryBaseMs: 1,
      fetchImpl: async () => {
        calls += 1;
        throw new TypeError(NETWORK_ERROR);
      },
    }).catch((caught: unknown) => caught);
    expect(calls).toBe(4);
    expect(error).toBeInstanceOf(WholeFileError);
    const failure = error as WholeFileError;
    expect(failure.code).toBe('network');
    expect(failure.url).toBe('https://cdn.test/a.mp4');
    expect(failure.message).toBe(`Не удалось получить данные от cdn.test: соединение срывалось 4 раза подряд (${NETWORK_ERROR}).`);
    expect(failure.action).toContain('«Повторить»');
    expect(failure.action).toContain('в новой вкладке');
    expect(failure.action).not.toContain('Повторы не обходят');
  });

  it('отмена во время паузы не превращается в ещё одну попытку', async () => {
    const controller = new AbortController();
    let calls = 0;
    const pending = fetchMediaResponse('https://cdn.test/a.mp4', {
      signal: controller.signal,
      networkRetryBaseMs: 10_000,
      fetchImpl: async () => {
        calls += 1;
        throw new TypeError(NETWORK_ERROR);
      },
    });
    setTimeout(() => controller.abort(), 20);
    const error = await pending.catch((caught: unknown) => caught);
    expect((error as WholeFileError).code).toBe('aborted');
    expect(calls).toBe(1);
  });

  it('не ждёт заголовков вечно: молчащий сервер получает повтор', async () => {
    let calls = 0;
    const response = await fetchMediaResponse('https://cdn.test/a.mp4', {
      headersTimeoutMs: 30,
      networkRetryBaseMs: 1,
      fetchImpl: (_input, init) => {
        calls += 1;
        if (calls > 1) return Promise.resolve(new Response('ok'));
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
        });
      },
    });
    expect(response.status).toBe(200);
    expect(calls).toBe(2);

    const silent = await fetchMediaResponse('https://cdn.test/b.mp4', {
      headersTimeoutMs: 10,
      networkRetryBaseMs: 1,
      attempts: 2,
      fetchImpl: (_input, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      }),
    }).catch((caught: unknown) => caught);
    expect((silent as WholeFileError).message).toContain('нет ответа за 1 с');
  });

  it('отличает сетевой срыв от отмены и от собственных ошибок', () => {
    expect(isNetworkReject(new TypeError(NETWORK_ERROR))).toBe(true);
    expect(isNetworkReject(new TypeError('Error in input stream'))).toBe(true);
    expect(isNetworkReject(new DOMException('aborted', 'AbortError'))).toBe(false);
    expect(isNetworkReject(networkFailure('https://cdn.test/a', 'x', 1))).toBe(false);
  });
});

describe('загрузка диапазонами переживает срыв одного соединения', () => {
  it('сорванный запрос куска повторяется, а не роняет весь файл', async () => {
    const data = pattern(600_000);
    const server = rangedServer(data, (request) => {
      if (request.index === 3) throw new TypeError(NETWORK_ERROR);
      return undefined;
    });
    const result = await downloadSegmented('https://cdn.test/a.mp4', {
      fetchImpl: server.fetch,
      connections: 3,
      chunkSize: 100_000,
      networkRetryBaseMs: 1,
    });
    expect(result.bytes).toEqual(data);
    expect(server.requests.length).toBe(Math.ceil(data.byteLength / 100_000) + 1);
  });

  it('обрыв посреди тела докачивается с того же байта', async () => {
    const data = pattern(600_000);
    const server = rangedServer(data, (request) => (request.index === 2 ? { cutAfter: 30_000 } : undefined));
    const result = await downloadSegmented('https://cdn.test/a.mp4', {
      fetchImpl: server.fetch,
      connections: 1,
      chunkSize: 100_000,
      networkRetryBaseMs: 1,
    });
    expect(result.bytes).toEqual(data);
    const cut = server.requests[1]!;
    const resumed = server.requests[2]!;
    expect(resumed.start).toBe(cut.start + 30_000);
    expect(resumed.end).toBe(cut.end);
    // Каждый байт с сервера пришёл ровно один раз.
    expect(server.sentBytes()).toBe(data.byteLength);
  });

  it('429 на куске повторяется с паузой из Retry-After', async () => {
    const data = pattern(300_000);
    const server = rangedServer(data, (request) => (request.index === 2 ? { status: 429 } : undefined));
    const result = await downloadSegmented('https://cdn.test/a.mp4', {
      fetchImpl: server.fetch,
      connections: 2,
      chunkSize: 100_000,
    });
    expect(result.bytes).toEqual(data);
  });

  it('обрыв в начале файла не теряет первые байты', async () => {
    const data = pattern(300_000);
    const server = rangedServer(data, (request) => (request.index === 1 ? { cutAfter: 1000 } : undefined));
    const result = await downloadSegmented('https://cdn.test/a.mp4', {
      fetchImpl: server.fetch,
      connections: 2,
      chunkSize: 100_000,
      networkRetryBaseMs: 1,
    });
    expect(result.bytes).toEqual(data);
    expect(server.requests[1]?.start).toBe(1000);
  });

  it('сервер без Range: обрыв даёт понятную ошибку, а не «Error in input stream»', async () => {
    const data = pattern(200_000);
    const fetchImpl: typeof fetch = async () => new Response(cutStream(data, 50_000), {
      status: 200,
      headers: { 'content-type': 'video/mp4', 'content-length': String(data.byteLength) },
    });
    const error = await downloadSegmented('https://cdn.test/a.mp4', { fetchImpl, networkRetryBaseMs: 1 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WholeFileError);
    expect((error as WholeFileError).code).toBe('network');
    expect((error as WholeFileError).message).toContain('Не удалось получить данные от cdn.test');
  });

  it('если срыв повторяется на каждом запросе, загрузка заканчивается понятной ошибкой', async () => {
    const data = pattern(300_000);
    const server = rangedServer(data, (request) => {
      if (request.index > 1) throw new TypeError(NETWORK_ERROR);
      return undefined;
    });
    const error = await downloadSegmented('https://cdn.test/a.mp4', {
      fetchImpl: server.fetch,
      connections: 2,
      chunkSize: 100_000,
      networkRetryBaseMs: 1,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WholeFileError);
    expect((error as WholeFileError).message).toMatch(/^Не удалось получить данные от cdn\.test: соединение срывалось 4 раза подряд/);
  });
});

describe('HLS: обрыв посреди сегмента', () => {
  it('сегмент запрашивается заново и сборка доходит до конца', async () => {
    let segmentCalls = 0;
    const file = await assembleHls('https://cdn.test/cut.m3u8', {
      fetchImpl: async (input) => {
        if (String(input).endsWith('cut.m3u8')) return new Response('#EXTM3U\n#EXTINF:1,\nseg.ts\n#EXT-X-ENDLIST\n');
        segmentCalls += 1;
        const body = new Uint8Array([1, 2, 3, 4]);
        return new Response(segmentCalls === 1 ? cutStream(body, 2) : body, { status: 200 });
      },
    });
    expect([...file.bytes]).toEqual([1, 2, 3, 4]);
    expect(segmentCalls).toBe(2);
  });
});

describe('скрытый отказ сервера без доступа к домену', () => {
  it('говорит, что ответ скрыт, и предлагает разрешить доступ', () => {
    const error = hiddenResponseFailure('https://cdn.example/v.mp4?sig=1');
    expect(error.code).toBe('network');
    expect(error.message).toBe('Сервер cdn.example не отдал файл, а браузер скрыл его ответ: у расширения нет доступа к cdn.example.');
    expect(error.action).toContain('«Разрешить доступ» для cdn.example');
    expect(error.action).toContain('ссылка могла устареть');
  });

  it('диагностика про сервер видео не говорит о встроенном плеере', () => {
    const item = permissionDiagnostic('https://cdn.example', 'Загрузка файла сорвалась с сетевой ошибкой.', 'download');
    expect(item.code).toBe('PERMISSION_REQUIRED');
    expect(item.subject).toBe('https://cdn.example');
    expect(item.title).toBe('Нет доступа к серверу видео');
    expect(item.detail).not.toContain('плеер');
    expect(permissionDiagnostic('https://player.example', 'x').title).toBe('Нет доступа к встроенному источнику');
  });
});

type RangeRequest = { index: number; start: number; end: number };
type Fault = { status?: number; cutAfter?: number } | undefined;

/** Сервер диапазонов в памяти: `fault` решает, что сделать с N-м запросом. */
function rangedServer(data: Uint8Array, fault: (request: RangeRequest) => Fault) {
  const requests: RangeRequest[] = [];
  let sent = 0;
  const fetchImpl: typeof fetch = async (_input, init) => {
    const range = new Headers(init?.headers).get('range') ?? '';
    const parsed = /^bytes=(\d+)-(\d*)$/.exec(range);
    const start = parsed ? Number(parsed[1]) : 0;
    const end = parsed && parsed[2] ? Math.min(Number(parsed[2]), data.byteLength - 1) : data.byteLength - 1;
    const request = { index: requests.length + 1, start, end };
    requests.push(request);
    const plan = fault(request);
    if (plan?.status) return new Response('busy', { status: plan.status, headers: { 'retry-after': '0' } });
    const slice = data.slice(start, end + 1);
    const body = plan?.cutAfter != null ? cutStream(slice, plan.cutAfter) : slice;
    sent += plan?.cutAfter != null ? Math.min(plan.cutAfter, slice.byteLength) : slice.byteLength;
    return new Response(body, {
      status: 206,
      headers: {
        'content-range': `bytes ${start}-${end}/${data.byteLength}`,
        'content-length': String(end - start + 1),
        'accept-ranges': 'bytes',
        'content-type': 'video/mp4',
      },
    });
  };
  return { fetch: fetchImpl, requests, sentBytes: () => sent };
}

/** Тело, которое отдаёт `after` байт и рвётся так же, как сокет в Firefox. */
function cutStream(bytes: Uint8Array, after: number): ReadableStream<Uint8Array> {
  let delivered = after <= 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!delivered) {
        delivered = true;
        controller.enqueue(bytes.slice(0, after));
        return;
      }
      controller.error(new TypeError('Error in input stream'));
    },
  });
}

function pattern(size: number): Uint8Array {
  const out = new Uint8Array(size);
  for (let index = 0; index < size; index += 1) out[index] = (index * 7 + 3) % 251;
  return out;
}
