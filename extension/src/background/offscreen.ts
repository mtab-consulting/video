import browser from 'webextension-polyfill';
import { assembleHls, type AssembleResult } from '../discovery/hls-assemble';
import { canStreamToDisk, openDiskStream, type DiskStream } from './stream-store';
import { readWholeFile, WholeFileError } from './whole-file';
import { startCapture, type CaptureHandle } from './capture';
import { failureFromDomError, type RecordingFailure } from '../common/recording';
import { wholeFileSaveResult } from '../common/download-status';

const releases = new Map<string, () => Promise<void>>();
const recordings = new Map<string, AbortController>();
const captures = new Map<string, CaptureHandle>();
/** Отмена отдельных загрузок/сборок по идентификатору задачи. */
const stops = new Map<string, AbortController>();

browser.runtime.onMessage.addListener(((message, _sender, sendResponse) => {
  if (!isRecord(message)) return undefined;
  if (message.type === 'OFFSCREEN_PING') {
    sendResponse({ ok: true, capture: typeof MediaRecorder !== 'undefined' });
    return undefined;
  }
  if (message.type === 'OFFSCREEN_REVOKE' && typeof message.url === 'string') {
    const release = releases.get(message.url);
    releases.delete(message.url);
    URL.revokeObjectURL(message.url);
    void Promise.resolve(release?.()).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (message.type === 'OFFSCREEN_STOP') {
    const taskId = typeof message.taskId === 'string' ? message.taskId : '';
    recordings.get(taskId)?.abort();
    sendResponse({ ok: true });
    return undefined;
  }
  if (message.type === 'OFFSCREEN_HLS_PAUSE') {
    const taskId = typeof message.taskId === 'string' ? message.taskId : '';
    const flag = pauseFlags.get(taskId);
    if (flag) flag.value = message.paused === true;
    sendResponse({ ok: true });
    return undefined;
  }
  if (message.type === 'OFFSCREEN_RECORD') {
    const taskId = typeof message.taskId === 'string' ? message.taskId : '';
    if (!taskId || recordings.has(taskId)) {
      sendResponse({ ok: true });
      return undefined;
    }
    const controller = new AbortController();
    recordings.set(taskId, controller);
    void recordFile(message, controller.signal).finally(() => recordings.delete(taskId));
    sendResponse({ ok: true });
    return undefined;
  }
  if (message.type === 'OFFSCREEN_CANCEL') {
    const taskId = typeof message.taskId === 'string' ? message.taskId : '';
    stops.get(taskId)?.abort();
    stops.delete(taskId);
    sendResponse({ ok: true });
    return undefined;
  }
  if (message.type === 'OFFSCREEN_ASSEMBLE') {
    const taskId = typeof message.taskId === 'string' ? message.taskId : '';
    void assembleFile(message)
      .then((result) => sendResponse(result))
      .catch((error: unknown) => sendResponse(failure(error)))
      .finally(() => stops.delete(taskId));
    return true;
  }
  if (message.type === 'OFFSCREEN_CAPTURE_START') {
    void beginCapture(message).then(sendResponse).catch((error: unknown) => sendResponse(failure(error)));
    return true;
  }
  if (message.type === 'OFFSCREEN_CAPTURE_PAUSE') {
    const tapeId = typeof message.tapeId === 'string' ? message.tapeId : '';
    if (message.paused === true) captures.get(tapeId)?.pause();
    else captures.get(tapeId)?.resume();
    sendResponse({ ok: true });
    return undefined;
  }
  if (message.type === 'OFFSCREEN_CAPTURE_STOP') {
    const tapeId = typeof message.tapeId === 'string' ? message.tapeId : '';
    void endCapture(tapeId, typeof message.reason === 'string' ? message.reason : undefined)
      .then((result) => sendResponse(result))
      .catch((error: unknown) => sendResponse(failure(error)));
    return true;
  }
  if (message.type === 'OFFSCREEN_CAPTURE_RELEASE') {
    const tapeId = typeof message.tapeId === 'string' ? message.tapeId : '';
    const handle = captures.get(tapeId);
    captures.delete(tapeId);
    void Promise.resolve(handle?.release()).then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: true }));
    return true;
  }
  if (message.type !== 'OFFSCREEN_SAVE') return undefined;
  void saveFile(message)
    .then((result) => sendResponse(result))
    .catch((error: unknown) => {
      sendResponse(failure(error));
    });
  return true;
}) as Parameters<typeof browser.runtime.onMessage.addListener>[0]);

async function beginCapture(message: Record<string, unknown>): Promise<Record<string, unknown>> {
  const tapeId = typeof message.tapeId === 'string' ? message.tapeId : '';
  if (!tapeId) return { ok: false, error: 'Нет идентификатора записи.' };
  if (captures.has(tapeId)) return { ok: true, already: true };
  const streamId = typeof message.streamId === 'string' ? message.streamId : undefined;
  const started = await startCapture({
    streamId,
    displayMedia: message.displayMedia === true,
    onProgress: (snapshot) => {
      void browser.runtime.sendMessage({
        type: 'TAB_RECORD_PROGRESS',
        tapeId,
        bytes: snapshot.bytes,
        chunks: snapshot.chunks,
        paused: snapshot.paused,
        mimeType: snapshot.mimeType,
        audio: snapshot.audio,
      }).catch(() => undefined);
    },
    onEnded: (reason) => {
      void browser.runtime.sendMessage({ type: 'TAB_RECORD_ENDED', tapeId, reason }).catch(() => undefined);
    },
  });
  if ('error' in started) {
    return { ok: false, error: started.error.message, action: started.error.action, code: started.error.code };
  }
  captures.set(tapeId, started.handle);
  const snapshot = started.handle.snapshot();
  void browser.runtime.sendMessage({
    type: 'TAB_RECORD_PROGRESS',
    tapeId,
    bytes: snapshot.bytes,
    chunks: snapshot.chunks,
    paused: snapshot.paused,
    mimeType: snapshot.mimeType,
    audio: snapshot.audio,
  }).catch(() => undefined);
  void browser.runtime.sendMessage({ type: 'TAB_RECORD_STARTED', tapeId }).catch(() => undefined);
  return { ok: true, mimeType: snapshot.mimeType, audio: snapshot.audio };
}

async function endCapture(tapeId: string, reason: string | undefined): Promise<Record<string, unknown>> {
  const handle = captures.get(tapeId);
  if (!handle) return { ok: false, error: 'Запись уже закрыта.', code: 'internal' };
  captures.delete(tapeId);
  const result = await handle.stop();
  if (!result.ok) {
    await handle.release();
    const error: RecordingFailure | undefined = result.error;
    return { ok: false, error: error?.message, action: error?.action, code: error?.code ?? 'internal', reason };
  }
  const url = result.url || '';
  if (!url) return { ok: false, error: 'Файл записи не создан.', code: 'internal' };
  releases.set(url, () => handle.release());
  return {
    ok: true,
    objectUrl: url,
    size: result.size,
    mimeType: result.mimeType,
    chunks: result.chunks,
    notice: result.notice,
    reason,
  };
}

async function assembleFile(message: Record<string, unknown>): Promise<Record<string, unknown>> {
  const job = readJob(message);
  if (!job.url) return { ok: false, error: 'Нет адреса плейлиста.', action: 'Повторите сканирование.', code: 'http' };
  const disk = await tryDisk();
  const controller = new AbortController();
  if (job.taskId) stops.set(job.taskId, controller);
  try {
    const file = await assembleHls(job.url, {
      variantUrl: job.variantUrl,
      referrer: job.referrer,
      sink: disk?.sink,
      segmentConcurrency: typeof message.segmentConcurrency === 'number' ? message.segmentConcurrency : undefined,
      signal: controller.signal,
      onProgress: (progress) => reportSegments(job, progress.doneSegments, progress.totalSegments),
    });
    return await publish(disk, file, job.filename);
  } catch (error) {
    await disk?.abort();
    throw error;
  }
}

async function recordFile(message: Record<string, unknown>, signal: AbortSignal): Promise<void> {
  const job = readJob(message);
  if (!job.url || job.tabId == null || !job.taskId) return;
  const tapeId = typeof message.tapeId === 'string' ? message.tapeId : '';
  const paused = { value: false };
  pauseFlags.set(job.taskId, paused);
  const disk = await tryDisk();
  let objectUrl = '';
  try {
    const file = await assembleHls(job.url, {
      variantUrl: job.variantUrl,
      referrer: job.referrer,
      sink: disk?.sink,
      record: {
        signal,
        paused: () => paused.value,
        maxSeconds: typeof message.maxSeconds === 'number' ? message.maxSeconds : undefined,
        maxBytes: typeof message.maxBytes === 'number' ? message.maxBytes : undefined,
        onTick: (tick) => {
          void browser.runtime.sendMessage({
            type: 'HLS_RECORD_TICK',
            tapeId,
            tabId: job.tabId,
            taskId: job.taskId,
            bytes: tick.bytes,
            segments: tick.segments,
            durationSec: tick.durationSec,
            gaps: tick.gaps,
            discontinuities: tick.discontinuities,
          }).catch(() => undefined);
        },
      },
      onProgress: (progress) => reportSegments(job, progress.doneSegments, progress.totalSegments),
    });
    const saved = await publish(disk, file, job.filename);
    objectUrl = typeof saved.objectUrl === 'string' ? saved.objectUrl : '';
    await browser.runtime.sendMessage({
      type: 'ASSEMBLE_READY',
      tabId: job.tabId,
      taskId: job.taskId,
      tapeId,
      notice: file.notice,
      limit: file.limit,
      ...saved,
    });
  } catch (error) {
    if (objectUrl) await forget(objectUrl);
    else await disk?.abort();
    const failed = failure(error);
    await browser.runtime.sendMessage({ type: 'ASSEMBLE_READY', tabId: job.tabId, taskId: job.taskId, tapeId, ...failed }).catch(() => undefined);
  } finally {
    pauseFlags.delete(job.taskId);
  }
}

const pauseFlags = new Map<string, { value: boolean }>();

async function forget(url: string): Promise<void> {
  const release = releases.get(url);
  releases.delete(url);
  URL.revokeObjectURL(url);
  await release?.();
}

async function publish(disk: DiskStream | null, file: AssembleResult, filename: string | undefined): Promise<Record<string, unknown>> {
  const base = (filename || 'video').replace(/\.(m3u8|ts|mp4)$/i, '') || 'video';
  const finalName = `${base}.${file.extension}`;
  if (disk) {
    const saved = await disk.finish();
    releases.set(saved.url, () => disk.release());
    return { ok: true, objectUrl: saved.url, filename: finalName, size: saved.size, total: saved.size, extension: file.extension };
  }
  const objectUrl = rememberBytes(file.bytes, file.mime);
  return { ok: true, objectUrl, filename: finalName, size: file.size || file.bytes.byteLength, total: file.size || file.bytes.byteLength, extension: file.extension };
}

function reportSegments(job: { tabId?: number; taskId: string }, done: number, total: number): void {
  const now = Date.now();
  const finished = total > 0 && done === total;
  if (!finished && now - (progressAt.get(job.taskId) ?? 0) < 400) return;
  progressAt.set(job.taskId, now);
  void browser.runtime.sendMessage({
    type: 'DOWNLOAD_PROGRESS',
    phase: 'segments',
    tabId: job.tabId,
    taskId: job.taskId,
    received: done,
    total,
  }).catch(() => undefined);
}

const progressAt = new Map<string, number>();

function readJob(message: Record<string, unknown>): { url: string; taskId: string; tabId?: number; filename?: string; variantUrl?: string; referrer?: string } {
  return {
    url: typeof message.url === 'string' ? message.url : '',
    taskId: typeof message.taskId === 'string' ? message.taskId : '',
    tabId: typeof message.tabId === 'number' ? message.tabId : undefined,
    filename: typeof message.filename === 'string' ? message.filename : undefined,
    variantUrl: typeof message.variantUrl === 'string' ? message.variantUrl : undefined,
    referrer: typeof message.referrer === 'string' ? message.referrer : undefined,
  };
}

async function tryDisk(): Promise<DiskStream | null> {
  try {
    if (!canStreamToDisk()) return null;
    return await openDiskStream();
  } catch {
    return null;
  }
}

function rememberBytes(bytes: Uint8Array, mime: string): string {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return URL.createObjectURL(new Blob([copy], { type: mime || 'application/octet-stream' }));
}

function failure(error: unknown): Record<string, unknown> {
  if (error instanceof WholeFileError) return { ok: false, error: error.message, action: error.action, code: error.code };
  const dom = failureFromDomError(error);
  if (dom.code !== 'internal') return { ok: false, error: dom.message, action: dom.action, code: dom.code };
  return { ok: false, error: error instanceof Error ? error.message : String(error), action: 'Нажмите «Повторить».', code: 'network' };
}

async function saveFile(message: Record<string, unknown>): Promise<Record<string, unknown>> {
  const url = typeof message.url === 'string' ? message.url : '';
  const taskId = typeof message.taskId === 'string' ? message.taskId : '';
  const tabId = typeof message.tabId === 'number' ? message.tabId : undefined;
  const filename = typeof message.filename === 'string' ? message.filename : undefined;
  const mime = typeof message.mime === 'string' ? message.mime : undefined;
  const expectedBytes = typeof message.expectedBytes === 'number' ? message.expectedBytes : undefined;
  const referrer = typeof message.referrer === 'string' ? message.referrer : undefined;
  const connections = typeof message.connections === 'number' ? message.connections : undefined;
  if (!url) return { ok: false, error: 'Нет адреса файла.', action: 'Повторите сканирование.', code: 'http' };

  let progressAt = 0;
  const controller = new AbortController();
  if (taskId) stops.set(taskId, controller);
  let file: Awaited<ReturnType<typeof readWholeFile>>;
  try {
    file = await readWholeFile(url, {
      expectedBytes,
      referrer,
      connections,
      signal: controller.signal,
      onProgress: (received, total) => {
        const now = Date.now();
        if (received !== total && now - progressAt < 400) return;
        progressAt = now;
        void browser.runtime.sendMessage({ type: 'DOWNLOAD_PROGRESS', tabId, taskId, received, total }).catch(() => undefined);
      },
    });
  } finally {
    stops.delete(taskId);
  }

  // `ranged` едет вместе с файлом: service worker не видит отчёт загрузки,
  // которая шла здесь, и иначе не узнает про откат на одно соединение.
  return wholeFileSaveResult({
    objectUrl: rememberBytes(file.bytes, mime || 'application/octet-stream'),
    filename,
    size: file.bytes.byteLength,
    total: file.total,
    ranged: file.report.ranged,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
