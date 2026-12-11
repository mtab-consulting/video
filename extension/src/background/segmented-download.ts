import { abortedError, isNetworkReject, networkFailure, WholeFileError } from '../common/download-errors';
import { AdaptiveLimiter, clampConcurrency } from '../common/concurrency';
import {
  acceptsByteRanges,
  backoffDelay,
  DEFAULT_ATTEMPTS,
  fetchMediaResponse,
  networkBackoffDelay,
  openRangeHeader,
  parseContentRange,
  rangeHeader,
  sleep,
  type FetchContext,
  type RetryInfo,
} from './http';

/**
 * Загрузка одного файла несколькими соединениями по `Range`.
 *
 * Старая версия делала проверочный запрос, выбрасывала его тело, а потом
 * качала файл целиком одним соединением. На канале с задержкой одно
 * соединение упирается в RTT, а не в полосу: время ≈ размер / окно TCP плюс
 * RTT на каждое окно. aria2 и yt-dlp в такой ситуации открывают несколько
 * диапазонов параллельно — то же делаем здесь.
 *
 * Что важно сохранить:
 * - один проход: первые байты первого ответа идут в файл, а не в мусор;
 * - сервер без `Range` (200 вместо 206, нет `Accept-Ranges`) — откат на одно
 *   соединение по уже открытому телу, без повторного скачивания;
 * - обрыв докачивается с места, а не с нуля (`Range: bytes=<получено>-`),
 *   и у каждого куска свои повторы: один сорванный запрос из десятков не
 *   должен ронять весь файл;
 * - отмена освобождает соединения: у каждого `fetch` есть сигнал, тела
 *   ответов закрываются;
 * - куски приходят вразнобой, а пишутся строго по смещениям.
 */

export type RangeSink = {
  /** Записать кусок по абсолютному смещению. Вызывается только по порядку. */
  writeAt(chunk: Uint8Array, offset: number): Promise<void> | void;
};

export type SegmentedResult = {
  size: number;
  /** Сервер отдавал диапазоны: загрузка шла параллельно. */
  ranged: boolean;
  /** Сколько соединений реально работало одновременно. */
  peakConnections: number;
  /** Сколько HTTP-запросов ушло на файл, включая повторы. */
  requests: number;
  /** Собранные байты, если приёмник не задан. */
  bytes?: Uint8Array;
  /** `Content-Type` первого ответа — для проверки «это медиа, а не HTML». */
  mime: string;
  /** Статус первого ответа: 206 значит диапазоны, 200 — нет. */
  status: number;
  /** Начало файла (до 64 байт) — для проверки сигнатуры контейнера. */
  head: Uint8Array;
};

export type SegmentedOptions = FetchContext & {
  expectedBytes?: number;
  maxBytes?: number;
  sink?: RangeSink;
  /** Верхняя граница одновременных соединений на файл. */
  connections?: number;
  /** С какого числа соединений начинать: растём по ходу, если сеть держит. */
  startConnections?: number;
  /** Размер куска в байтах; по умолчанию подбирается под размер файла. */
  chunkSize?: number;
  attempts?: number;
  onProgress?: (received: number, total?: number) => void;
  onRetry?: (info: RetryInfo) => void;
  /** Откат к одному соединению: сервер не понимает Range. */
  onFallback?: (reason: 'no-range' | 'unknown-total') => void;
};

const MIN_CHUNK = 256 * 1024;
const MAX_CHUNK = 8 * 1024 * 1024;
/**
 * Сколько байт просим первым запросом. Достаточно для сигнатуры контейнера,
 * но мало, чтобы ждать его дольше одного RTT: иначе параллельные соединения
 * стартуют с задержкой, которую как раз и убираем.
 */
const HEAD_BYTES = 64 * 1024;
/** Сколько байт начала файла достаточно для сигнатуры контейнера. */
const SNIFF_BYTES = 64;
export const DEFAULT_CONNECTIONS = 6;
export const MAX_CONNECTIONS = 16;

export type Chunk = { start: number; end: number };

export function chunkPlan(total: number, connections: number, chunkSize?: number, from = 0): Chunk[] {
  if (!(total > from)) return [];
  const size = chunkSize != null && chunkSize > 0
    ? Math.min(MAX_CHUNK, Math.max(1, chunkSize))
    : Math.min(MAX_CHUNK, Math.max(MIN_CHUNK, Math.ceil(total / Math.max(1, connections * 4))));
  const plan: Chunk[] = [];
  for (let start = from; start < total; start += size) {
    plan.push({ start, end: Math.min(start + size, total) - 1 });
  }
  return plan;
}

export async function downloadSegmented(url: string, options: SegmentedOptions = {}): Promise<SegmentedResult> {
  const maxBytes = options.maxBytes ?? Number.POSITIVE_INFINITY;
  const wanted = clampConcurrency(options.connections ?? DEFAULT_CONNECTIONS, { min: 1, max: MAX_CONNECTIONS });
  // Начинаем сразу с заданного предела: это и есть «разумное число» из
  // настроек. Снижаемся при ошибках и потом снова растём — как делает aria2.
  const startLimit = clampConcurrency(options.startConnections ?? wanted, { min: 1, max: wanted });
  const attempts = Math.max(1, options.attempts ?? DEFAULT_ATTEMPTS);
  const store = createStore(options.sink);
  const stats = { requests: 0, peak: 0 };
  let active = 0;
  const withRequest = async <T>(job: () => Promise<T>): Promise<T> => {
    stats.requests += 1;
    active += 1;
    stats.peak = Math.max(stats.peak, active);
    try {
      return await job();
    } finally {
      active -= 1;
    }
  };

  const firstChunk: Chunk = { start: 0, end: (options.chunkSize ?? HEAD_BYTES) - 1 };
  const first = await withRequest(() => fetchMediaResponse(url, {
    ...options,
    range: rangeHeader(firstChunk.start, firstChunk.end),
    attempts,
  }));
  assertUsableStatus(first);
  assertNotHtml(first);

  const mime = (first.headers.get('content-type') || '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
  const firstRangeStart = parseContentRange(first.headers.get('content-range'))?.start;
  if (firstRangeStart != null && firstRangeStart > 0) {
    // Сервер ответил не с начала файла: такие байты нельзя класть в смещение 0.
    void first.body?.cancel().catch(() => undefined);
    throw new WholeFileError(
      'Сервер отдал диапазон не с начала файла.',
      'Повторите загрузку. Расширение не склеивает файл из чужих смещений.',
      'incomplete',
    );
  }
  const rangeCapable = first.status === 206 && acceptsByteRanges(first);
  const total = totalOf(first, options.expectedBytes);
  if (total != null && total > maxBytes) {
    void first.body?.cancel().catch(() => undefined);
    throw tooLarge(total, maxBytes);
  }

  if (!rangeCapable || total == null) {
    options.onFallback?.(rangeCapable ? 'unknown-total' : 'no-range');
    const streamed = await streamSequential(first, store, SNIFF_BYTES, maxBytes, options.onProgress);
    let size = streamed.size;
    let head = streamed.head;
    let bodyError = streamed.error;
    if (bodyError && options.signal?.aborted) throw abortedError();
    // Без `Range` докачать с места нельзя: сервер отдаст файл заново с нуля.
    if (bodyError && !rangeCapable) throw networkFailure(url, bodyError, 1);
    let failures = bodyError ? 1 : 0;
    // Диапазоны работают, но полный размер сервер не назвал: продолжаем
    // открытыми запросами `bytes=<получено>-`, пока не придёт 416 или пусто.
    if (rangeCapable && total == null) {
      for (let guard = 0; guard < 512; guard += 1) {
        if (failures > 0) {
          if (failures >= attempts) throw networkFailure(url, bodyError, failures);
          const delayMs = networkBackoffDelay(failures, options.networkRetryBaseMs);
          options.onRetry?.({ attempt: failures, delayMs, error: 'соединение оборвалось посреди ответа' });
          await sleep(delayMs, options.signal);
        }
        const next = await withRequest(() => fetchMediaResponse(url, {
          ...options,
          range: openRangeHeader(size),
          attempts,
        }));
        if (next.status === 416) {
          void next.body?.cancel().catch(() => undefined);
          break;
        }
        assertUsableStatus(next);
        const start = parseContentRange(next.headers.get('content-range'))?.start;
        if (start != null && start > size) {
          void next.body?.cancel().catch(() => undefined);
          throw new WholeFileError(
            'Сервер отдал кусок не с того места.',
            'Повторите загрузку. Расширение не склеивает дырявый файл.',
            'incomplete',
          );
        }
        const before = size;
        const piece = await streamSequential(next, store, SNIFF_BYTES, maxBytes, (received, inner) => {
          options.onProgress?.(received, inner != null ? inner : undefined);
        }, size);
        if (piece.head.byteLength > 0 && head.byteLength < SNIFF_BYTES) head = piece.head;
        size = piece.size;
        if (piece.error) {
          if (options.signal?.aborted) throw abortedError();
          bodyError = piece.error;
          failures = size > before ? 1 : failures + 1;
          continue;
        }
        failures = 0;
        if (size === before) break;
        options.onProgress?.(size, undefined);
      }
    }
    const bytes = store.finish();
    return {
      size,
      ranged: rangeCapable,
      peakConnections: stats.peak,
      requests: stats.requests,
      mime,
      status: first.status,
      head,
      ...(bytes ? { bytes } : {}),
    };
  }

  const headLimit = Math.min(firstChunk.end + 1, total);
  const head = await readHead(first, headLimit);
  if (head.byteLength > 0) await store.writeAt(head, 0);
  let written = head.byteLength;
  options.onProgress?.(written, total);

  const plan = chunkPlan(total, wanted, options.chunkSize, written);
  const stage = new OrderedWrite(plan);

  const limiter = new AdaptiveLimiter({ min: 1, max: wanted, start: startLimit });
  const controller = new AbortController();
  const outer = options.signal;
  const onOuterAbort = (): void => controller.abort();
  outer?.addEventListener('abort', onOuterAbort, { once: true });

  let failure: unknown;
  let writeChain: Promise<void> = Promise.resolve();

  const drain = async (): Promise<void> => {
    for (;;) {
      const piece = stage.take();
      if (!piece) return;
      if (written !== piece.start) {
        throw new WholeFileError(
          'Куски файла пришли не по порядку смещений.',
          'Повторите загрузку: расширение не склеивает файл с дырами.',
          'incomplete',
        );
      }
      await store.writeAt(piece.bytes, piece.start);
      written += piece.bytes.byteLength;
    }
  };
  const scheduleDrain = (): void => {
    writeChain = writeChain.then(drain).catch((error: unknown) => {
      failure ??= error;
      controller.abort();
    });
  };

  let cursor = 0;
  const lane = async (): Promise<void> => {
    for (;;) {
      if (failure != null || controller.signal.aborted) return;
      const index = cursor;
      if (index >= plan.length) return;
      cursor += 1;
      const chunk = plan[index]!;
      let piece: Uint8Array;
      try {
        piece = await limiter.run(() => {
          stats.requests += 1;
          stats.peak = Math.max(stats.peak, limiter.active);
          return fetchRange(url, chunk, {
            ...options,
            signal: controller.signal,
            attempts,
            onRetry: (info) => {
              limiter.note('error');
              options.onRetry?.(info);
            },
          });
        });
      } catch (error) {
        limiter.note('error');
        failure ??= error;
        controller.abort();
        return;
      }
      limiter.note('ok');
      stage.put(index, piece);
      options.onProgress?.(Math.min(written + stage.queued, total), total);
      scheduleDrain();
    }
  };

  try {
    const lanes = Math.min(wanted, Math.max(1, plan.length));
    await Promise.all(Array.from({ length: lanes }, () => lane()));
    await writeChain;
    await drain();
  } finally {
    outer?.removeEventListener('abort', onOuterAbort);
  }
  if (outer?.aborted) throw abortedError();
  if (failure != null) throw failure;
  if (written < total) {
    throw new WholeFileError(
      `Сервер отдал ${written} из ${total} байт.`,
      'Нажмите «Повторить». Если сервер отдаёт только часть, целого файла по этой ссылке нет.',
      'incomplete',
    );
  }
  options.onProgress?.(written, total);
  const bytes = store.finish();
  return {
    size: written,
    ranged: true,
    peakConnections: stats.peak,
    requests: stats.requests,
    mime,
    status: first.status,
    head: head.subarray(0, SNIFF_BYTES),
    ...(bytes ? { bytes } : {}),
  };
}

/** Собирает куски в один массив: когда файл остаётся в памяти. */
export function collectChunks(chunks: Uint8Array[], size: number): Uint8Array {
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

type Store = {
  writeAt(chunk: Uint8Array, offset: number): Promise<void>;
  finish(): Uint8Array | undefined;
};

function createStore(sink: RangeSink | undefined): Store {
  if (sink) {
    return {
      async writeAt(chunk, offset) {
        await sink.writeAt(chunk, offset);
      },
      finish: () => undefined,
    };
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  return {
    async writeAt(chunk, offset) {
      chunks.push(chunk);
      size = Math.max(size, offset + chunk.byteLength);
    },
    finish: () => collectChunks(chunks, size),
  };
}

/** Буфер, который отдаёт куски строго по порядку смещений. */
class OrderedWrite {
  private readonly slots = new Map<number, Uint8Array>();
  private next = 0;
  queued = 0;

  constructor(private readonly plan: Chunk[]) {}

  put(index: number, bytes: Uint8Array): void {
    this.slots.set(index, bytes);
    this.queued += bytes.byteLength;
  }

  take(): { start: number; bytes: Uint8Array } | undefined {
    const bytes = this.slots.get(this.next);
    const chunk = this.plan[this.next];
    if (!bytes || !chunk) return undefined;
    this.slots.delete(this.next);
    this.next += 1;
    this.queued -= bytes.byteLength;
    return { start: chunk.start, bytes };
  }
}

async function fetchRange(
  url: string,
  chunk: Chunk,
  options: FetchContext & { attempts?: number; onRetry?: (info: RetryInfo) => void },
): Promise<Uint8Array> {
  const wanted = chunk.end - chunk.start + 1;
  const buffer = new Uint8Array(wanted);
  let offset = 0;
  // Подряд неудачных проходов без единого нового байта. Проход, который
  // принёс данные и оборвался, счётчик сбрасывает: докачка идёт с места.
  let failures = 0;
  const attempts = Math.max(1, options.attempts ?? DEFAULT_ATTEMPTS);
  while (offset < wanted) {
    if (options.signal?.aborted) throw abortedError();
    const response = await fetchMediaResponse(url, {
      ...options,
      range: rangeHeader(chunk.start + offset, chunk.end),
      attempts,
    });
    if (response.status === 416) {
      void response.body?.cancel().catch(() => undefined);
      break;
    }
    assertUsableStatus(response);
    if (response.status !== 206) {
      void response.body?.cancel().catch(() => undefined);
      throw new WholeFileError(
        'Сервер перестал отдавать диапазоны посреди загрузки.',
        'Повторите: файл скачается одним соединением.',
        'incomplete',
      );
    }
    assertNotHtml(response);
    const start = parseContentRange(response.headers.get('content-range'))?.start;
    if (start != null && start !== chunk.start + offset) {
      void response.body?.cancel().catch(() => undefined);
      throw new WholeFileError(
        'Сервер отдал кусок не с того места.',
        'Повторите загрузку. Расширение не склеивает дырявый файл.',
        'incomplete',
      );
    }
    const read = await readInto(response, buffer, offset, wanted - offset);
    offset += read.written;
    if (read.error == null && read.written > 0) {
      failures = 0;
      continue;
    }
    if (read.error != null && options.signal?.aborted) throw abortedError();
    failures = read.written > 0 ? 1 : failures + 1;
    if (failures >= attempts) {
      if (read.error != null) throw networkFailure(url, read.error, failures);
      break;
    }
    const delayMs = read.error != null ? networkBackoffDelay(failures, options.networkRetryBaseMs) : backoffDelay(failures);
    options.onRetry?.(read.error != null
      ? { attempt: failures, delayMs, error: 'соединение оборвалось посреди ответа' }
      : { attempt: failures, delayMs, status: response.status });
    await sleep(delayMs, options.signal);
  }
  if (offset < wanted) {
    throw new WholeFileError(
      `Кусок файла пришёл не целиком: ${offset} из ${wanted} байт.`,
      'Повторите загрузку. Расширение не склеивает файл с дырами.',
      'incomplete',
    );
  }
  return buffer;
}

/**
 * Читает тело в буфер. Сетевой обрыв посреди тела не бросается, а
 * возвращается вместе с уже полученными байтами: вызывающий докачает остаток.
 */
async function readInto(response: Response, target: Uint8Array, at: number, limit: number): Promise<{ written: number; error?: unknown }> {
  const body = response.body;
  if (!body) {
    try {
      const bytes = new Uint8Array(await response.arrayBuffer());
      const take = Math.min(bytes.byteLength, limit);
      target.set(bytes.subarray(0, take), at);
      return { written: take };
    } catch (error) {
      if (!isNetworkReject(error)) throw error;
      return { written: 0, error };
    }
  }
  const reader = body.getReader();
  let written = 0;
  try {
    while (written < limit) {
      const step = await reader.read();
      if (step.done) break;
      const take = Math.min(step.value.byteLength, limit - written);
      target.set(step.value.subarray(0, take), at + written);
      written += take;
    }
  } catch (error) {
    if (!isNetworkReject(error)) throw error;
    return { written, error };
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return { written };
}

/**
 * Читает начало файла до `limit` байт. Сервер вправе отдать меньше (например,
 * один короткий диапазон), и это не ошибка: остаток докачается запросами,
 * начиная с фактического смещения. Обрыв посреди начала — тоже: план кусков
 * стартует с того байта, где оборвалось.
 */
async function readHead(response: Response, limit: number): Promise<Uint8Array> {
  const buffer = new Uint8Array(limit);
  const read = await readInto(response, buffer, 0, limit);
  if (read.written === 0 && read.error == null) {
    throw new WholeFileError(
      'Сервер не отдал начало файла.',
      'Нажмите «Повторить». Если ответ пустой, ссылка могла устареть.',
      'incomplete',
    );
  }
  return read.written === limit ? buffer : buffer.subarray(0, read.written);
}

async function streamSequential(
  response: Response,
  store: Store,
  sniffBytes: number,
  maxBytes: number,
  onProgress: ((received: number, total?: number) => void) | undefined,
  base = 0,
): Promise<{ size: number; head: Uint8Array; error?: unknown }> {
  const declared = Number(response.headers.get('content-length'));
  const total = Number.isFinite(declared) && declared > 0 ? declared + base : undefined;
  const reader = response.body?.getReader();
  const head = new Uint8Array(sniffBytes);
  let headLength = 0;
  let size = base;
  const remember = (chunk: Uint8Array): void => {
    if (headLength >= sniffBytes) return;
    const take = Math.min(chunk.byteLength, sniffBytes - headLength);
    head.set(chunk.subarray(0, take), headLength);
    headLength += take;
  };
  if (!reader) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (size + bytes.byteLength > maxBytes) throw tooLarge(size + bytes.byteLength, maxBytes);
    remember(bytes);
    await store.writeAt(bytes, base);
    onProgress?.(size + bytes.byteLength, total ?? bytes.byteLength);
    return { size: size + bytes.byteLength, head: head.subarray(0, headLength) };
  }
  try {
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      if (size + step.value.byteLength > maxBytes) throw tooLarge(size + step.value.byteLength, maxBytes);
      // Копия обязательна: буфер `fetch` переиспользуется следующим чтением.
      const copy = step.value.slice();
      remember(copy);
      await store.writeAt(copy, size);
      size += copy.byteLength;
      onProgress?.(size, total);
    }
  } catch (error) {
    if (!isNetworkReject(error)) throw error;
    return { size, head: head.subarray(0, headLength), error };
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return { size, head: head.subarray(0, headLength) };
}

function assertNotHtml(response: Response): void {
  const type = (response.headers.get('content-type') || '').toLowerCase();
  if (!type.includes('text/html')) return;
  void response.body?.cancel().catch(() => undefined);
  throw new WholeFileError(
    'Сервер вернул HTML-страницу вместо видеофайла.',
    'Запустите ролик заново и повторите: ссылка, скорее всего, уже не ведёт на файл.',
    'http',
  );
}

function assertUsableStatus(response: Response): void {
  const expired = (response.headers.get('x-link-expired') || '').toLowerCase() === 'true';
  if (expired || response.status === 410) {
    void response.body?.cancel().catch(() => undefined);
    throw new WholeFileError(
      'Ссылка просрочена или сервер отклонил подпись.',
      'Запустите воспроизведение ещё раз. Расширение не выписывает новые токены и не обходит отказ сервера.',
      'http',
    );
  }
  if (response.status === 401 || response.status === 403) {
    void response.body?.cancel().catch(() => undefined);
    throw new WholeFileError(
      `Сервер отклонил скачивание (HTTP ${response.status}).`,
      'Обновите страницу и запустите ролик. Авторизация не обходится.',
      'http',
    );
  }
  if (response.status === 404) {
    void response.body?.cancel().catch(() => undefined);
    throw new WholeFileError(
      'Файл не найден (HTTP 404).',
      'Перезагрузите страницу с мониторингом: у ролика мог появиться новый адрес.',
      'http',
    );
  }
  if (response.status >= 400 && response.status !== 416) {
    void response.body?.cancel().catch(() => undefined);
    throw new WholeFileError(
      `Сервер вернул HTTP ${response.status} вместо файла.`,
      'Повторите попытку. Если ссылка короткая, запустите воспроизведение ещё раз.',
      'http',
    );
  }
}

function totalOf(response: Response, expected?: number): number | undefined {
  const fromRange = parseContentRange(response.headers.get('content-range'))?.total;
  const declared = Number(response.headers.get('content-length'));
  const candidates = [
    fromRange,
    response.status === 206 ? undefined : Number.isFinite(declared) && declared > 0 ? declared : undefined,
    expected,
  ].filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0);
  return candidates.length > 0 ? Math.max(...candidates) : undefined;
}

function tooLarge(size: number, maxBytes: number): WholeFileError {
  return new WholeFileError(
    `Файл ${size} байт больше предела ${maxBytes} байт для сборки в памяти расширения.`,
    'Откройте файл по прямой ссылке или запишите вкладку.',
    'too-large',
  );
}
