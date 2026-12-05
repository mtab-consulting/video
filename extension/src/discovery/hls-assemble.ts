import { formatBytes } from '../common/format';
import { JSON_SCAN_LIMIT } from '../common/types';
import { MAX_IN_MEMORY_BYTES, WholeFileError } from '../background/whole-file';
import { parseHlsPlaylist, type HlsByteRange, type HlsSegment, type PlaylistParse } from './hls-playlist';
import { LiveWindowTracker, liveNotice, pollIntervalMs } from './hls-live';

export const STREAM_MAX_BYTES = 8 * 1024 * 1024 * 1024;

export type ByteSink = {
  write(chunk: Uint8Array): Promise<void>;
};

const CONCURRENCY = 4;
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
    onProgress?: (progress: AssembleProgress) => void;
  } = {},
): Promise<AssembleResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxBytes = options.maxBytes ?? (options.sink ? STREAM_MAX_BYTES : MAX_IN_MEMORY_BYTES);
  const master = await loadPlaylist(playlistUrl, fetchImpl, options.referrer);
  rejectProtected(master);
  let media = master;
  let mediaUrl = playlistUrl;
  let variantUrl: string | undefined;
  if (master.kind === 'master') {
    variantUrl = chooseVariant(master, options.variantUrl);
    mediaUrl = variantUrl;
    media = await loadPlaylist(variantUrl, fetchImpl, options.referrer);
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
  if (options.record) {
    return recordWindow(mediaUrl, media, fetchImpl, options.referrer, writer, mapState, variantUrl, options.record, options.onProgress);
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
  await writeOrdered(media.segments, fetchImpl, options.referrer, writer, mapState, () => {
    doneSegments += 1;
    options.onProgress?.({ receivedBytes: writer.size, doneSegments, totalSegments: media.segments.length });
  });
  return finishResult(media, writer, media.segments.length, variantUrl);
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
): Promise<AssembleResult> {
  const tracker = new LiveWindowTracker();
  let playlist = first;
  let duplicates = 0;
  let emptyPasses = 0;
  let fragmented = false;
  let limit: 'time' | 'size' | undefined;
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
      await writeOrdered(pending, fetchImpl, referrer, writer, mapState, () => undefined);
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
  return result;
}

async function writeOrdered(
  segments: HlsSegment[],
  fetchImpl: typeof fetch,
  referrer: string | undefined,
  writer: Writer,
  mapState: { key: string },
  onSegment: () => void,
): Promise<void> {
  const maps = new Map<string, Uint8Array>();
  for (const segment of segments) {
    if (!segment.mapUrl) continue;
    const key = mapKey(segment);
    if (maps.has(key)) continue;
    maps.set(key, await fetchBytes(fetchImpl, segment.mapUrl, segment.mapByteRange, referrer));
  }
  const slots: Array<Uint8Array | undefined> = new Array(segments.length);
  let cursor = 0;
  let chain = Promise.resolve();
  const drain = (): Promise<void> => {
    chain = chain.then(async () => {
      while (cursor < segments.length && slots[cursor]) {
        const segment = segments[cursor];
        const body = slots[cursor];
        slots[cursor] = undefined;
        cursor += 1;
        if (!segment || !body) {
          throw new WholeFileError(
            `Сегмент ${cursor} не скачался.`,
            'Нажмите «Повторить». Уже полученные сегменты не сохраняются как готовый ролик.',
            'incomplete',
          );
        }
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
    });
    return chain;
  };
  await runPool(segments.length, CONCURRENCY, async (index) => {
    const segment = segments[index];
    if (!segment) return;
    slots[index] = await fetchBytes(fetchImpl, segment.url, segment.byteRange, referrer);
    await drain();
  });
  await chain;
  if (cursor !== segments.length) {
    throw new WholeFileError(
      `Сегмент ${cursor + 1} не скачался.`,
      'Нажмите «Повторить». Уже полученные сегменты не сохраняются как готовый ролик.',
      'incomplete',
    );
  }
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

async function loadPlaylist(url: string, fetchImpl: typeof fetch, referrer?: string): Promise<PlaylistParse> {
  const bytes = await fetchBytes(fetchImpl, url, undefined, referrer, JSON_SCAN_LIMIT);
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

async function fetchBytes(
  fetchImpl: typeof fetch,
  url: string,
  range: HlsByteRange | undefined,
  referrer: string | undefined,
  maxBytes = MAX_IN_MEMORY_BYTES,
): Promise<Uint8Array> {
  let delay = 200;
  let lastStatus = 0;
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    let response: Response;
    try {
      response = await fetchImpl(url, requestInit(referrer, rangeHeader(range)));
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      if (attempt === ATTEMPTS - 1) {
        throw new WholeFileError(
          `Не удалось скачать сегмент: ${cause}`,
          'Проверьте соединение и доступ к домену CDN, затем нажмите «Повторить».',
          'network',
        );
      }
      await wait(delay);
      delay = Math.min(delay * 2, 8000);
      continue;
    }
    lastStatus = response.status;
    if (response.status === 429 || response.status >= 500) {
      if (attempt === ATTEMPTS - 1) break;
      await wait(retryDelay(response.headers.get('retry-after'), delay));
      delay = Math.min(delay * 2, 8000);
      continue;
    }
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
    if (response.status >= 400 || response.status === 0) {
      throw new WholeFileError(
        `Сервер вернул HTTP ${response.status} вместо сегмента.`,
        'Нажмите «Повторить». Если ссылка короткая, запустите воспроизведение ещё раз.',
        'http',
      );
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes || looksLikeHtml(bytes)) {
      throw new WholeFileError(
        looksLikeHtml(bytes) ? 'Вместо сегмента пришла HTML-страница.' : 'Сегмент больше объёма, который можно собрать.',
        'Обновите страницу. Если ролик защищён или ссылка истекла, сборка останавливается.',
        looksLikeHtml(bytes) ? 'http' : 'too-large',
      );
    }
    return bytes;
  }
  throw new WholeFileError(
    `Сегмент не скачался после повторов${lastStatus ? ` (HTTP ${lastStatus})` : ''}.`,
    'Подождите и нажмите «Повторить». Повторы учитывают Retry-After, но не обходят отказ сервера.',
    lastStatus >= 500 || lastStatus === 429 ? 'network' : 'http',
  );
}

function rangeHeader(range: HlsByteRange | undefined): string | undefined {
  if (!range || range.start == null) return undefined;
  return `bytes=${range.start}-${range.start + range.length - 1}`;
}

function requestInit(referrer: string | undefined, range: string | undefined): RequestInit {
  const headers = new Headers();
  if (range) headers.set('Range', range);
  const init: RequestInit = {
    method: 'GET',
    cache: 'no-store',
    credentials: 'include',
    redirect: 'follow',
    headers,
  };
  if (referrer) {
    init.referrer = referrer;
    init.referrerPolicy = 'strict-origin-when-cross-origin';
  }
  return init;
}

function mapKey(segment: HlsSegment): string {
  return `${segment.mapUrl ?? ''}\u001f${segment.mapByteRange?.start ?? ''}\u001f${segment.mapByteRange?.length ?? ''}`;
}

function looksLikeHtml(bytes: Uint8Array): boolean {
  const head = new TextDecoder().decode(bytes.subarray(0, 48)).trim().toLowerCase();
  return head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('<head');
}

function retryDelay(header: string | null, fallback: number): number {
  if (!header) return fallback;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 8000);
  const date = Date.parse(header);
  if (Number.isFinite(date)) return Math.min(Math.max(0, date - Date.now()), 8000);
  return fallback;
}

async function runPool(count: number, limit: number, worker: (index: number) => Promise<void>): Promise<void> {
  let next = 0;
  const lanes = Math.max(1, Math.min(limit, count));
  await Promise.all(Array.from({ length: lanes }, async () => {
    while (next < count) {
      const index = next;
      next += 1;
      await worker(index);
    }
  }));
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

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
