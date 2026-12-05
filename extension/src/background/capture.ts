import {
  MEDIA_RECORDER_MIMES,
  failureFromDomError,
  type RecordingFailure,
} from '../common/recording';
import { canStreamToDisk, openDiskStream, type DiskStream } from './stream-store';

/**
 * Запись живого потока через MediaRecorder. Живёт в offscreen-документе (Chrome),
 * потому что popup закрывается вместе с фокусом, и в боковой панели (Firefox),
 * где нет ни tabCapture, ни offscreen API.
 *
 * Байты не копятся в памяти: чанки сразу уходят в OPFS-поток, в памяти
 * остаётся один чанк. Если OPFS недоступен, чанки пишутся в массив, но не
 * больше MEMORY_CHUNK_LIMIT — дальше запись честно останавливается.
 */

const MEMORY_CHUNK_LIMIT = 512 * 1024 * 1024;
const CHUNK_MS = 1000;

export type CaptureSnapshot = {
  bytes: number;
  chunks: number;
  paused: boolean;
  mimeType: string;
  audio: boolean;
};

export type CaptureResult = {
  ok: boolean;
  url?: string;
  size: number;
  mimeType: string;
  chunks: number;
  notice?: string;
  error?: RecordingFailure;
};

export type CaptureHandle = {
  snapshot(): CaptureSnapshot;
  pause(): void;
  resume(): void;
  stop(): Promise<CaptureResult>;
  release(): Promise<void>;
};

export type CaptureInput = {
  streamId?: string;
  displayMedia?: boolean;
  onProgress?: (snapshot: CaptureSnapshot) => void;
  onEnded?: (reason: string) => void;
};

type TabCaptureApi = {
  getMediaStreamId?: (options?: { consumerTabId?: number; targetTabId?: number }) => Promise<string>;
};

export function tabCaptureApi(): TabCaptureApi | undefined {
  return (globalThis as { chrome?: { tabCapture?: TabCaptureApi } }).chrome?.tabCapture;
}

export function hasMediaDevices(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function';
}

export function pickRecorderMime(): string {
  if (typeof MediaRecorder === 'undefined') return '';
  for (const candidate of MEDIA_RECORDER_MIMES) {
    try {
      if (MediaRecorder.isTypeSupported(candidate)) return candidate;
    } catch {
      /* Проверяем следующий вариант. */
    }
  }
  return '';
}

/** Звук вкладки остаётся слышным: поток подключён и к выходу, а не только к рекордеру. */
function keepAudible(stream: MediaStream): AudioContext | undefined {
  try {
    const scope = globalThis as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext };
    const Ctor = scope.AudioContext ?? scope.webkitAudioContext;
    if (!Ctor) return undefined;
    const context = new Ctor();
    const source = context.createMediaStreamSource(stream);
    source.connect(context.destination);
    void context.resume().catch(() => undefined);
    return context;
  } catch {
    return undefined;
  }
}

export async function openTabStream(
  input: CaptureInput,
): Promise<{ stream: MediaStream; notice?: string } | { error: RecordingFailure }> {
  if (!hasMediaDevices()) {
    return { error: failureFromDomError(new Error('navigator.mediaDevices недоступен')) };
  }
  if (input.streamId) {
    const streamId = input.streamId;
    const chromeMediaSource = 'tab';
    const audioConstraints = { mandatory: { chromeMediaSource, chromeMediaSourceId: streamId } } as unknown as MediaTrackConstraints;
    const videoConstraints = { mandatory: { chromeMediaSource, chromeMediaSourceId: streamId } } as unknown as MediaTrackConstraints;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: videoConstraints });
      return { stream };
    } catch (error) {
      const failure = failureFromDomError(error);
      if (failure.code !== 'unsupported' && failure.code !== 'internal') return { error: failure };
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ video: videoConstraints, audio: false });
        return { stream, notice: 'Звук вкладки не отдался: в файле только видео.' };
      } catch (retry) {
        return { error: failureFromDomError(retry) };
      }
    }
  }
  if (!input.displayMedia) {
    return { error: failureFromDomError(new Error('Нет ни tabCapture, ни getDisplayMedia')) };
  }
  const media = navigator.mediaDevices as unknown as { getDisplayMedia?: (options: MediaStreamConstraints) => Promise<MediaStream> };
  if (typeof media.getDisplayMedia !== 'function') {
    return { error: failureFromDomError(new Error('getDisplayMedia не поддерживается')) };
  }
  try {
    const stream = await media.getDisplayMedia({ video: { frameRate: { ideal: 30 } }, audio: true });
    return {
      stream,
      notice: stream.getAudioTracks().length === 0
        ? 'Браузер не добавил звук в захват: в файле только видео. Звук вкладки отдаёт только tabCapture в Chrome.'
        : undefined,
    };
  } catch (error) {
    return { error: failureFromDomError(error) };
  }
}

export async function startCapture(input: CaptureInput): Promise<{ handle: CaptureHandle } | { error: RecordingFailure }> {
  if (typeof MediaRecorder === 'undefined') {
    return { error: failureFromDomError(new Error('MediaRecorder не поддерживается')) };
  }
  const opened = await openTabStream(input);
  if ('error' in opened) return { error: opened.error };
  const stream = opened.stream;
  const requestedMime = pickRecorderMime();
  let recorder: MediaRecorder;
  try {
    recorder = requestedMime ? new MediaRecorder(stream, { mimeType: requestedMime }) : new MediaRecorder(stream);
  } catch (error) {
    stopTracks(stream);
    return { error: failureFromDomError(error) };
  }
  const audioContext = keepAudible(stream);
  let disk: DiskStream | null = null;
  try {
    if (canStreamToDisk()) disk = await openDiskStream();
  } catch {
    disk = null;
  }

  const memory: Uint8Array[] = [];
  let bytes = 0;
  let chunks = 0;
  let paused = false;
  let stopping = false;
  let failure: RecordingFailure | undefined;
  let objectUrl: string | undefined;
  const notes: string[] = [];
  if (opened.notice) notes.push(opened.notice);

  const snapshot = (): CaptureSnapshot => ({
    bytes,
    chunks,
    paused,
    mimeType: recorder.mimeType || requestedMime || 'video/webm',
    audio: stream.getAudioTracks().length > 0,
  });

  const write = async (chunk: Uint8Array): Promise<void> => {
    bytes += chunk.byteLength;
    chunks += 1;
    if (disk) {
      await disk.sink.write(chunk);
      return;
    }
    if (bytes > MEMORY_CHUNK_LIMIT) {
      failure = {
        code: 'out-of-memory',
        message: 'Поток не помещается в память расширения: запись на диск недоступна, а предел в памяти — 512 МБ.',
        action: 'Нажмите «Стоп» раньше: при переполнении памяти частичный файл не сохраняется. Если найден манифест HLS, запишите поток через него.',
      };
      throw new Error('memory-limit');
    }
    memory.push(chunk);
  };

  const finish = async (): Promise<CaptureResult> => {
    const mimeType = snapshot().mimeType;
    stopTracks(stream);
    void audioContext?.close().catch(() => undefined);
    if (failure) {
      await disk?.abort();
      return { ok: false, size: 0, mimeType, chunks, error: failure };
    }
    if (bytes === 0) {
      await disk?.abort();
      return {
        ok: false,
        size: 0,
        mimeType,
        chunks: 0,
        error: {
          code: 'no-media',
          message: 'Запись не дала ни одного байта: вкладка не отдавала кадры.',
          action: 'Запустите воспроизведение на странице и начните запись ещё раз. Защищённые и служебные страницы не захватываются.',
        },
      };
    }
    if (disk) {
      try {
        const saved = await disk.finish();
        objectUrl = saved.url;
        return { ok: true, url: saved.url, size: saved.size, mimeType, chunks, notice: notes.join(' ') || undefined };
      } catch (error) {
        return { ok: false, size: bytes, mimeType, chunks, error: failureFromDomError(error) };
      }
    }
    const merged = new Uint8Array(bytes);
    let offset = 0;
    for (const piece of memory) {
      merged.set(piece, offset);
      offset += piece.byteLength;
    }
    notes.push('Файл собран в памяти расширения: браузер не дал потоковую запись на диск.');
    objectUrl = URL.createObjectURL(new Blob([merged], { type: mimeType }));
    return { ok: true, url: objectUrl, size: merged.byteLength, mimeType, chunks, notice: notes.join(' ') || undefined };
  };

  let stoppingPromise: Promise<CaptureResult> | null = null;
  const stop = (): Promise<CaptureResult> => {
    if (stoppingPromise) return stoppingPromise;
    stoppingPromise = (async () => {
      try {
        if (recorder.state !== 'inactive') {
          await new Promise<void>((resolve) => {
            const done = (): void => resolve();
            recorder.addEventListener('stop', done, { once: true });
            recorder.stop();
            setTimeout(done, 4000);
          });
        }
      } catch {
        /* Рекордер мог уже остановиться сам. */
      }
      return finish();
    })();
    return stoppingPromise;
  };

  recorder.addEventListener('dataavailable', (event) => {
    if (!event.data || event.data.size === 0) return;
    const blob = event.data;
    void blob.arrayBuffer().then(async (buffer) => {
      if (stopping) return;
      try {
        await write(new Uint8Array(buffer));
        input.onProgress?.(snapshot());
      } catch {
        stopping = true;
        void stop();
      }
    }).catch(() => undefined);
  });
  recorder.addEventListener('error', (event) => {
    const error = (event as unknown as { error?: unknown }).error;
    failure = failureFromDomError(error ?? new Error('MediaRecorder error'));
    stopping = true;
    void stop();
  });
  for (const track of stream.getTracks()) {
    track.addEventListener('ended', () => {
      if (stopping) return;
      stopping = true;
      input.onEnded?.('Захват вкладки завершился: поток закрыт.');
      void stop();
    });
  }
  try {
    recorder.start(CHUNK_MS);
  } catch (error) {
    stopTracks(stream);
    await disk?.abort();
    return { error: failureFromDomError(error) };
  }

  return {
    handle: {
      snapshot,
      pause() {
        if (recorder.state === 'recording') {
          recorder.pause();
          paused = true;
          input.onProgress?.(snapshot());
        }
      },
      resume() {
        if (recorder.state === 'paused') {
          recorder.resume();
          paused = false;
          input.onProgress?.(snapshot());
        }
      },
      stop,
      async release() {
        if (objectUrl) {
          URL.revokeObjectURL(objectUrl);
          objectUrl = undefined;
        }
        await disk?.release();
      },
    },
  };
}

function stopTracks(stream: MediaStream): void {
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      /* Дорожка могла уже остановиться. */
    }
  }
}
