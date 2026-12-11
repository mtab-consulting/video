import { formatBytes } from '../common/format';
import { JSON_SCAN_LIMIT } from '../common/types';
import { MAX_IN_MEMORY_BYTES } from '../background/whole-file';
import { WholeFileError, abortedError, isNetworkReject, networkFailure } from '../common/download-errors';
import { AdaptiveLimiter, clampConcurrency } from '../common/concurrency';
import { fetchMediaResponse, networkBackoffDelay, rangeHeader, sleep, type RetryInfo } from '../background/http';
import { parseHlsPlaylist, type HlsByteRange, type HlsSegment, type PlaylistParse } from './hls-playlist';
import { LiveWindowTracker, liveNotice, pollIntervalMs } from './hls-live';

export const STREAM_MAX_BYTES = 8 * 1024 * 1024 * 1024;

export type ByteSink = {
  write(chunk: Uint8Array): Promise<void>;
};

/** Сколько сегментов держим в работе одновременно, пока не сказано иное. */
export const DEFAULT_SEGMENT_CONCURRENCY = 6;
export const MAX_SEGMENT_CONCURRENCY = 16;
const ATTEMPTS = 4;

export type AssembleProgress = {
  receivedBytes: number;
  doneSegments: number;
  totalSegments: number;
};

export type AssembleResult = {
  bytes: Uint8Array;
  size: number;
  mime: string;
  extension: 'ts' | 'mp4';
  segmentCount: number;
  durationSec?: number;
  variantUrl?: string;
  notice?: string;
  /** Почему запись остановилась сама: предел длительности или размера. */
  limit?: 'time' | 'size';
  /** Сколько сегментов встретилось повторно и не попало в файл второй раз. */
  duplicatesSkipped?: number;
  /** Замер: сколько сегментов качалось одновременно. */
  peakConcurrency?: number;
};

export type RecordTick = {
  bytes: number;
  segments: number;
  /** Сумма EXTINF записанных сегментов, секунды. */
  durationSec: number;
  gaps: number;
  discontinuities: number;
};

export type RecordControl = {
  signal: AbortSignal;
  intervalMs?: number;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Пауза: окно не забираем, но и не рвём запись. */
  paused?: () => boolean;
  /** Предел активного времени записи в секундах (без пауз). */
  maxSeconds?: number;
  /** Предел размера файла в байтах. */
  maxBytes?: number;
  onTick?: (tick: RecordTick) => void;
};

export async function assembleHls(
  playlistUrl: string,
  options: {
    variantUrl?: string;
    referrer?: string;
    fetchImpl?: typeof fetch;
    maxBytes?: number;
    sink?: ByteSink;
    record?: RecordControl;
    /** Отмена сборки: прерывает запросы сегментов. */
    signal?: AbortSignal;
    /** Одновременных сегментов: больше не всегда быстрее. */
    segmentConcurrency?: number;
    onProgress?: (progress: AssembleProgress) => void;
  } = {},
): Promise<AssembleResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxBytes = options.maxBytes ?? (options.sink ? STREAM_MAX_BYTES : MAX_IN_MEMORY_BYTES);
  const signal = options.signal;
  const master = await loadPlaylist(playlistUrl, fetchImpl, options.referrer, signal);
  rejectProtected(master);
  let media = master;
  let mediaUrl = playlistUrl;
  let variantUrl: string | undefined;
  if (master.kind === 'master') {
    variantUrl = chooseVariant(master, options.variantUrl);
    mediaUrl = variantUrl;
    media = await loadPlaylist(variantUrl, fetchImpl, options.referrer, signal);
    rejectProtected(media);
    if (media.kind !== 'media' || (media.segments.length === 0 && !options.record)) {
      throw new WholeFileError(
        'Выбранный вариант не содержит законченного списка сегментов.',
        'Выберите другое качество или запустите воспроизведение ещё раз.',
        'http',
      );
    }
  }
  const writer = createWriter(options.sink, maxBytes);
  const mapState = { key: '' };
  const concurrency = clampConcurrency(
    options.segmentConcurrency ?? DEFAULT_SEGMENT_CONCURRENCY,
    { min: 1, max: MAX_SEGMENT_CONCURRENCY },
  );
  if (options.record) {
    // Для живого эфира окно маленькое и не хочется убегать вперёд по времени:
    // держим меньше соединений, чем при сборке готового VOD.
    return recordWindow(mediaUrl, media, fetchImpl, options.referrer, writer, mapState, variantUrl, options.record, options.onProgress, Math.min(concurrency, 4));
  }
  if (media.live || !media.ended) {
    throw new WholeFileError(
      'У плейлиста нет конца: это прямой эфир или скользящее окно.',
      'Нажмите «Записать», чтобы сохранить эфир с текущего момента. Сборка целиком ждёт плейлист с меткой ENDLIST.',
      'http',
    );
  }
  if (media.segments.length === 0) {
    throw new WholeFileError(
      'В плейлисте нет сегментов для сборки.',
      'Запустите воспроизведение ещё раз и повторите, когда список сегментов появится.',
      'http',
    );
  }
  let doneSegments = 0;
  options.onProgress?.({ receivedBytes: 0, doneSegments, totalSegments: media.segments.length });
  const peak = await writeOrdered(media.segments, fetchImpl, options.referrer, writer, mapState, concurrency, signal, () => {
    doneSegments += 1;
    options.onProgress?.({ receivedBytes: writer.size, doneSegments, totalSegments: media.segments.length });
  });
  return { ...finishResult(media, writer, media.segments.length, variantUrl), peakConcurrency: peak };
}

async function recordWindow(
  mediaUrl: string,
  first: PlaylistParse,
  fetchImpl: typeof fetch,
  referrer: string | undefined,
  writer: Writer,
  mapState: { key: string },
  variantUrl: string | undefined,
  record: RecordControl,
  onProgress: ((progress: AssembleProgress) => void) | undefined,
  concurrency: number,
): Promise<AssembleResult> {
  const tracker = new LiveWindowTracker();
  let playlist = first;
  let duplicates = 0;
  let emptyPasses = 0;
  let fragmented = false;
  let limit: 'time' | 'size' | undefined;
  let peak = 0;
  const clockStart = Date.now();
  let pausedTotal = 0;
  let pauseStarted: number | undefined = record.paused?.() ? clockStart : undefined;
  const syncPause = (): void => {
    const now = Date.now();
    const pausedNow = record.paused?.() === true;
    if (pausedNow && pauseStarted == null) pauseStarted = now;
    if (!pausedNow && pauseStarted != null) {
      pausedTotal += now - pauseStarted;
      pauseStarted = undefined;
    }
  };
  /** Активное время записи: пауза в него не входит, поэтому предел честный. */
  const activeSeconds = (): number => {
    const now = Date.now();
    const paused = pausedTotal + (pauseStarted != null ? now - pauseStarted : 0);
    return Math.max(0, now - clockStart - paused) / 1000;
  };
  const tick = (): void => {
    const snapshot = tracker.snapshot();
    record.onTick?.({
      bytes: writer.size,
      segments: snapshot.seen,
      durationSec: snapshot.durationSec,
      gaps: snapshot.gaps,
      discontinuities: snapshot.discontinuities,
    });
  };
  while (!record.signal.aborted) {
    rejectProtected(playlist);
    if (playlist.kind !== 'media') {
      throw new WholeFileError(
        'Эфир не отдал media-плейлист с сегментами.',
        'Запустите воспроизведение и нажмите «Записать» ещё раз.',
        'http',
      );
    }
    fragmented = fragmented || playlist.fragmented;
    const paused = record.paused?.() === true;
    const pending = tracker.pending(playlist.segments);
    if (pending.length === 0 && playlist.segments.length > 0) duplicates += playlist.segments.length;
    if (paused) {
      // На паузе окно не забираем: то, что уже ушло из окна, в файл не попадёт.
      const shift = tracker.noteShift(playlist.mediaSequence, playlist.segments[0]?.sequence);
      if (shift) tick();
    } else if (pending.length === 0) {
      emptyPasses += 1;
      if (tracker.size === 0 && emptyPasses >= 8) {
        throw new WholeFileError(
          'В окне эфира нет сегментов.',
          'Запустите воспроизведение и повторите запись, когда плеер начнёт запрашивать поток.',
          'incomplete',
        );
      }
      tracker.noteShift(playlist.mediaSequence, playlist.segments[0]?.sequence);
    } else {
      emptyPasses = 0;
      // Для записи сигнал не прокидываем внутрь пачки: остановка должна
      // сохранить уже полученные сегменты, а не превратиться в ошибку.
      peak = Math.max(peak, await writeOrdered(pending, fetchImpl, referrer, writer, mapState, concurrency, undefined, () => undefined));
      tracker.mark(pending, playlist.discontinuitySequence);
      onProgress?.({ receivedBytes: writer.size, doneSegments: tracker.size, totalSegments: 0 });
      tick();
    }
    if (record.maxSeconds != null && activeSeconds() >= record.maxSeconds) {
      limit = 'time';
      break;
    }
    if (record.maxBytes != null && writer.size >= record.maxBytes) {
      limit = 'size';
      break;
    }
    if (playlist.ended && pending.length === 0) break;
    const interval = record.intervalMs ?? pollIntervalMs(playlist.targetDurationSec);
    await waitFor(interval, record.signal, record.wait);
    syncPause();
    if (record.signal.aborted) break;
    playlist = await loadPlaylist(mediaUrl, fetchImpl, referrer);
  }
  if (tracker.size === 0) {
    throw new WholeFileError(
      record.signal.aborted ? 'Запись остановлена до первого сегмента.' : 'В окне эфира нет сегментов.',
      'Нажмите «Записать» и подождите, пока в окне появится хотя бы один сегмент.',
      'incomplete',
    );
  }
  const snapshot = tracker.snapshot();
  const result = finishResult({ ...playlist, fragmented }, writer, snapshot.seen, variantUrl, liveNotice(snapshot));
  result.duplicatesSkipped = duplicates;
  result.limit = limit;
  result.peakConcurrency = peak;
  return result;
}

/**
 * Качает сегменты параллельно, а пишет — строго по порядку списка.
 *
 * Раньше здесь был пул на 4 сегмента, но `await drain()` внутри воркера
 * выстраивал всю пачку в очередь к записи, и реального выигрыша от
 * параллельности почти не было. Теперь скачивание и склейка разведены:
 * сегменты качаются адаптивным окном, готовые ждут в слотах, курсор записи
 * двигается только по порядку. Ретраи считают ошибку как сигнал снизить окно.
 */
async function writeOrdered(
  segments: HlsSegment[],
  fetchImpl: typeof fetch,
  referrer: string | undefined,
  writer: Writer,
  mapState: { key: string },
  concurrency: number,
  signal: AbortSignal | undefined,
  onSegment: () => void,
): Promise<number> {
  const maps = new Map<string, Uint8Array>();
  const mapJobs = new Map<string, Promise<Uint8Array>>();
  const limiter = new AdaptiveLimiter({ min: 1, max: concurrency, start: concurrency });
  let active = 0;
  let peak = 0;

  const fetchSegment = async (url: string, range: HlsByteRange | undefined): Promise<Uint8Array> => {
    active += 1;
    peak = Math.max(peak, active);
    try {
      return await fetchBytes(fetchImpl, url, range, referrer, MAX_IN_MEMORY_BYTES, signal);
    } finally {
      active -= 1;
    }
  };

  /** Init-сегмент качается один раз даже при параллельных фрагментах. */
  const loadMap = async (segment: HlsSegment): Promise<void> => {
    if (!segment.mapUrl) return;
    const key = mapKey(segment);
    if (maps.has(key)) return;
    let job = mapJobs.get(key);
    if (!job) {
      job = limiter.run(() => fetchSegment(segment.mapUrl!, segment.mapByteRange));
      mapJobs.set(key, job);
    }
    try {
      const bytes = await job;
      limiter.note('ok');
      maps.set(key, bytes);
    } catch (error) {
      mapJobs.delete(key);
      throw error;
    }
  };

  const slots: Array<Uint8Array | undefined> = new Array(segments.length);
  let cursor = 0;
  let writeChain: Promise<void> = Promise.resolve();
  const drain = async (): Promise<void> => {
    while (cursor < segments.length) {
      const body = slots[cursor];
      const segment = segments[cursor];
      if (!body || !segment) return;
      slots[cursor] = undefined;
      cursor += 1;
      if (segment.mapUrl) {
        const key = mapKey(segment);
        if (key !== mapState.key) {
          const init = maps.get(key);
          if (!init) {
            throw new WholeFileError(
              'Не скачан инициализирующий сегмент fMP4.',
              'Нажмите «Повторить». Без init-сегмента фрагменты не собираются в файл.',
              'incomplete',
            );
          }
          await writer.push(init);
          mapState.key = key;
        }
      }
      await writer.push(body);
      onSegment();
    }
  };
  let failure: unknown;
  const scheduleDrain = (): void => {
    writeChain = writeChain.then(drain).catch((error: unknown) => {
      failure ??= error;
    });
  };

  let next = 0;
  const lane = async (): Promise<void> => {
    for (;;) {
      if (failure != null || signal?.aborted) return;
      const index = next;
      if (index >= segments.length) return;
      next += 1;
      const segment = segments[index];
      if (!segment) return;
      try {
        await loadMap(segment);
        const body = await limiter.run(() => fetchSegment(segment.url, segment.byteRange));
        limiter.note('ok');
        slots[index] = body;
        scheduleDrain();
      } catch (error) {
        limiter.note('error');
        failure ??= error;
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, segments.length)) }, () => lane()));
  await writeChain;
  if (signal?.aborted) throw abortedError();
  if (failure != null) throw failure;
  if (cursor !== segments.length) {
    throw new WholeFileError(
      `Сегмент ${cursor + 1} не скачался.`,
      'Нажмите «Повторить». Уже полученные сегменты не сохраняются как готовый ролик.',
      'incomplete',
    );
  }
  return Math.max(peak, 1);
}

function finishResult(
  media: Pick<PlaylistParse, 'fragmented' | 'durationSec' | 'segments'>,
  writer: Writer,
  segmentCount: number,
  variantUrl: string | undefined,
  notice?: string,
): AssembleResult {
  const fragmented = media.fragmented || media.segments.some((segment) => segment.mapUrl || /\.m4s(?=[?#]|$)/i.test(segment.url));
  return {
    bytes: writer.bytes(),
    size: writer.size,
    mime: fragmented ? 'video/mp4' : 'video/mp2t',
    extension: fragmented ? 'mp4' : 'ts',
    segmentCount,
    durationSec: media.durationSec,
    variantUrl,
    notice,
  };
}

type Writer = {
  size: number;
  push(chunk: Uint8Array): Promise<void>;
  bytes(): Uint8Array;
};

function createWriter(sink: ByteSink | undefined, maxBytes: number): Writer {
  const pieces: Uint8Array[] = [];
  const streaming = sink != null;
  const writer: Writer = {
    size: 0,
    async push(chunk) {
      if (writer.size + chunk.byteLength > maxBytes) {
        throw new WholeFileError(
          streaming
            ? `Ролик больше ${formatBytes(maxBytes) ?? `${maxBytes} Б`}. Сборка внутри расширения на этом останавливается.`
            : 'Собранный ролик не помещается в память расширения.',
          streaming
            ? 'Частичный файл не сохраняется. Для эфира нажмите «Стоп», пока запись меньше этого предела.'
            : 'Этот поток слишком большой для сборки внутри расширения. Прямой MP4 или WebM можно скачать отдельно, если он есть.',
          'too-large',
        );
      }
      if (sink) await sink.write(chunk);
      else pieces.push(chunk);
      writer.size += chunk.byteLength;
    },
    bytes: () => (sink ? new Uint8Array() : concat(pieces)),
  };
  return writer;
}

async function waitFor(
  ms: number,
  signal: AbortSignal,
  custom: ((ms: number, signal: AbortSignal) => Promise<void>) | undefined,
): Promise<void> {
  if (signal.aborted || ms <= 0) return;
  if (custom) {
    await custom(ms, signal);
    return;
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => resolve(), ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

function chooseVariant(playlist: PlaylistParse, requested: string | undefined): string {
  const urls = new Set(playlist.variants.map((variant) => variant.url));
  if (requested) {
    if (!urls.has(requested)) {
      throw new WholeFileError(
        'Выбранного качества нет в этом плейлисте.',
        'Откройте список ещё раз и выберите один из показанных вариантов.',
        'http',
      );
    }
    return requested;
  }
  const best = [...playlist.variants].sort((left, right) => (right.bandwidth ?? 0) - (left.bandwidth ?? 0))[0];
  if (!best) {
    throw new WholeFileError(
      'В master-плейлисте нет вариантов качества.',
      'Запустите воспроизведение ещё раз, чтобы получить media-плейлист.',
      'http',
    );
  }
  return best.url;
}

function rejectProtected(playlist: PlaylistParse): void {
  if (playlist.drm === 'none') return;
  throw new WholeFileError(
    playlist.drm === 'confirmed'
      ? 'Поток защищён DRM. Сегменты не скачиваются и не расшифровываются.'
      : 'Плейлист зашифрован AES-128. Сборка без отдельного согласия и доступного ключа не выполняется.',
    'Расширение не запрашивает ключ и не обходит защиту.',
    'http',
  );
}

async function loadPlaylist(url: string, fetchImpl: typeof fetch, referrer?: string, signal?: AbortSignal): Promise<PlaylistParse> {
  const bytes = await fetchBytes(fetchImpl, url, undefined, referrer, JSON_SCAN_LIMIT, signal);
  const text = new TextDecoder().decode(bytes);
  if (!text.includes('#EXTM3U')) {
    throw new WholeFileError(
      'По адресу плейлиста пришла не playlist-запись.',
      'Обновите страницу и запустите воспроизведение: подписанная ссылка могла истечь.',
      'http',
    );
  }
  const playlist = parseHlsPlaylist(text, url);
  if (playlist.kind === 'unknown') {
    throw new WholeFileError(
      'Плейлист не разобран: в нём нет вариантов и сегментов.',
      'Запустите воспроизведение ещё раз и повторите сборку.',
      'http',
    );
  }
  return playlist;
}

/**
 * Один сегмент. Повторы — только на сетевые ошибки, 408, 425, 429 и 5xx.
 * 401/403/404 окончательны: повторять их — значит зря тратить трафик и
 * задерживать честную ошибку до конца таймаута. Обрыв посреди тела сегмента —
 * тоже сетевая ошибка: сегмент короткий, его проще запросить заново целиком.
 */
async function fetchBytes(
  fetchImpl: typeof fetch,
  url: string,
  range: HlsByteRange | undefined,
  referrer: string | undefined,
  maxBytes = MAX_IN_MEMORY_BYTES,
  signal?: AbortSignal,
  onRetry?: (info: RetryInfo) => void,
): Promise<Uint8Array> {
  const rangeValue = rangeHeaderFor(range);
  for (let attempt = 1; ; attempt += 1) {
    const response = await fetchMediaResponse(url, {
      fetchImpl,
      referrer,
      range: rangeValue,
      signal,
      attempts: ATTEMPTS,
      onRetry: (info) => onRetry?.(info),
    });
    if (response.status >= 400) {
      void response.body?.cancel().catch(() => undefined);
      if (response.status === 401 || response.status === 403) {
        throw new WholeFileError(
          `Сервер отклонил сегмент (HTTP ${response.status}).`,
          'Обновите страницу и запустите ролик. Авторизация и подпись ссылки не обновляются расширением.',
          'http',
        );
      }
      if (response.status === 404) {
        throw new WholeFileError(
          'Сегмент не найден (HTTP 404).',
          'Перезагрузите страницу с мониторингом: список сегментов мог уже смениться.',
          'http',
        );
      }
      throw new WholeFileError(
        `Сервер вернул HTTP ${response.status} вместо сегмента.`,
        'Нажмите «Повторить». Если ссылка короткая, запустите воспроизведение ещё раз.',
        'http',
      );
    }
    let bytes: Uint8Array;
    try {
      bytes = await readBody(response, maxBytes);
    } catch (error) {
      if (!isNetworkReject(error)) throw error;
      if (signal?.aborted) throw abortedError();
      if (attempt >= ATTEMPTS) throw networkFailure(url, error, attempt);
      const delayMs = networkBackoffDelay(attempt);
      onRetry?.({ attempt, delayMs, error: 'соединение оборвалось посреди сегмента' });
      await sleep(delayMs, signal);
      continue;
    }
    if (looksLikeHtml(bytes)) {
      throw new WholeFileError(
        'Вместо сегмента пришла HTML-страница.',
        'Обновите страницу. Если ролик защищён или ссылка истекла, сборка останавливается.',
        'http',
      );
    }
    return bytes;
  }
}

async function readBody(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    void response.body?.cancel().catch(() => undefined);
    throw new WholeFileError(
      'Сегмент больше объёма, который можно собрать.',
      'Обновите страницу. Если ролик защищён или ссылка истекла, сборка останавливается.',
      'too-large',
    );
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      throw new WholeFileError(
        'Сегмент больше объёма, который можно собрать.',
        'Обновите страницу. Если ролик защищён или ссылка истекла, сборка останавливается.',
        'too-large',
      );
    }
    return bytes;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      total += step.value.byteLength;
      if (total > maxBytes) {
        throw new WholeFileError(
          'Сегмент больше объёма, который можно собрать.',
          'Обновите страницу. Если ролик защищён или ссылка истекла, сборка останавливается.',
          'too-large',
        );
      }
      chunks.push(step.value.slice());
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return concat(chunks);
}

function rangeHeaderFor(range: HlsByteRange | undefined): string | undefined {
  if (!range || range.start == null) return undefined;
  return rangeHeader(range.start, range.start + range.length - 1);
}

function mapKey(segment: HlsSegment): string {
  return `${segment.mapUrl ?? ''}\u001f${segment.mapByteRange?.start ?? ''}\u001f${segment.mapByteRange?.length ?? ''}`;
}

function looksLikeHtml(bytes: Uint8Array): boolean {
  const head = new TextDecoder().decode(bytes.subarray(0, 48)).trim().toLowerCase();
  return head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('<head');
}

function concat(pieces: Uint8Array[]): Uint8Array {
  const size = pieces.reduce((sum, piece) => sum + piece.byteLength, 0);
  const out = new Uint8Array(size);
  let offset = 0;
  for (const piece of pieces) {
    out.set(piece, offset);
    offset += piece.byteLength;
  }
  return out;
}
