import browser from 'webextension-polyfill';
import {
  createActiveClock,
  createTape,
  describeTape,
  extensionForMime,
  isTapeActive,
  limitStatus,
  recordingFailure,
  restrictUrlReason,
  type ActiveClock,
  type RecordingFailure,
  type TapeState,
} from '../common/recording';
import { summarizeTapes } from '../common/tapes';
import { findTape, patchTape, readTapes, upsertTape } from './tape-store';

/**
 * Запись живого потока вкладки.
 *
 * Chrome: `tabCapture.getMediaStreamId` вызывается здесь, а сам `MediaRecorder`
 * живёт в offscreen-документе — popup закрывается вместе с фокусом, поэтому
 * держать запись в нём нельзя.
 *
 * Firefox: `tabCapture` нет вовсе, offscreen-документа тоже. Там запись ведёт
 * панель (sidebar) через `getDisplayMedia`, а сюда приходит только прогресс.
 */

type OffscreenApi = {
  createDocument: (options: { url: string; reasons: string[]; justification: string }) => Promise<void>;
  hasDocument: () => Promise<boolean>;
  closeDocument?: () => Promise<void>;
};

type TabCaptureApi = {
  getMediaStreamId?: (options?: { consumerTabId?: number; targetTabId?: number }) => Promise<string>;
};

function offscreenApi(): OffscreenApi | undefined {
  return (globalThis as { chrome?: { offscreen?: OffscreenApi } }).chrome?.offscreen;
}

export function tabCaptureSupported(): boolean {
  return typeof (globalThis as { chrome?: { tabCapture?: TabCaptureApi } }).chrome?.tabCapture?.getMediaStreamId === 'function';
}

let stopTimer: ReturnType<typeof setInterval> | undefined;

/** Предел считается по активному времени: пауза его не съедает. */
function startLimitWatch(): void {
  if (stopTimer != null) return;
  stopTimer = setInterval(() => {
    void enforceLimits();
  }, 1000);
}

function stopLimitWatch(): void {
  if (stopTimer == null) return;
  clearInterval(stopTimer);
  stopTimer = undefined;
}

async function enforceLimits(): Promise<void> {
  const tapes = await readTapes();
  const running = tapes.filter((tape) => tape.phase === 'recording');
  if (running.length === 0) {
    stopLimitWatch();
    return;
  }
  for (const tape of running) {
    const status = limitStatus(tape);
    if (status.level !== 'exceeded') continue;
    const failure = recordingFailure(status.kind === 'size' ? 'too-large' : 'too-long', status.message);
    if (tape.mode === 'hls') {
      await patchTape(tape.id, { limit: status.kind, notice: failure.message });
      await stopHlsRecord(tape.id, 'limit');
    } else {
      await stopTabRecord(tape.id, 'limit', failure);
    }
  }
}

export async function registerLocalTape(input: { tabId: number; tabTitle?: string; pageUrl?: string }): Promise<TapeState> {
  const existing = (await readTapes()).find((tape) => tape.tabId === input.tabId && isTapeActive(tape));
  if (existing) return existing;
  const tape = createTape({
    id: newTapeId(),
    mode: 'tab',
    tabId: input.tabId,
    tabTitle: input.tabTitle,
    pageUrl: input.pageUrl,
  });
  await upsertTape(tape);
  await refreshIndicator();
  return tape;
}

export async function startTabRecord(input: {
  tabId: number;
  tabTitle?: string;
  pageUrl?: string;
  streamId?: string;
  displayMedia?: boolean;
}): Promise<{ ok: boolean; tape?: TapeState; error?: RecordingFailure }> {
  const tapes = await readTapes();
  const existing = tapes.find((tape) => tape.tabId === input.tabId && isTapeActive(tape));
  if (existing) return { ok: true, tape: existing };

  const restricted = restrictUrlReason(input.pageUrl || '');
  if (restricted) return { ok: false, error: restricted };
  if (typeof MediaRecorder === 'undefined' && !offscreenApi()) {
    return { ok: false, error: recordingFailure('unsupported') };
  }

  const capture = (globalThis as { chrome?: { tabCapture?: TabCaptureApi } }).chrome?.tabCapture;
  // Firefox: нет ни tabCapture, ни offscreen. Запись поведёт панель через getDisplayMedia,
  // поэтому здесь записи не заводим: иначе в списке останется «неудавшаяся» запись.
  if (!input.streamId && !input.displayMedia && typeof capture?.getMediaStreamId !== 'function') {
    return { ok: false, error: recordingFailure('unsupported') };
  }

  const tape = createTape({
    id: newTapeId(),
    mode: 'tab',
    tabId: input.tabId,
    tabTitle: input.tabTitle,
    pageUrl: input.pageUrl,
  });
  await upsertTape(tape);
  await refreshIndicator();

  let streamId = input.streamId;
  if (!streamId && capture?.getMediaStreamId && !input.displayMedia) {
    try {
      streamId = await capture.getMediaStreamId({ targetTabId: input.tabId });
    } catch (error) {
      // Chrome без активного вызова расширения streamId не выдаёт. Вызывающий
      // код по коду `not-invoked` перейдёт на getDisplayMedia.
      const failure = captureFailure(error);
      await patchTape(tape.id, { phase: 'failed', error: failure });
      await refreshIndicator();
      return { ok: false, tape: (await findTape(tape.id)) ?? tape, error: failure };
    }
  }
  if (!streamId && !input.displayMedia) {
    const failure = recordingFailure('unsupported');
    await patchTape(tape.id, { phase: 'failed', error: failure });
    await refreshIndicator();
    return { ok: false, tape: (await findTape(tape.id)) ?? tape, error: failure };
  }

  try {
    await ensureOffscreen('Записываем поток вкладки: popup закрывается, а MediaRecorder работает в фоновом документе.');
  } catch (error) {
    const failure = recordingFailure('unsupported', error instanceof Error ? error.message : undefined);
    await patchTape(tape.id, { phase: 'failed', error: failure });
    await refreshIndicator();
    return { ok: false, tape: (await findTape(tape.id)) ?? tape, error: failure };
  }
  const response = await browser.runtime.sendMessage({
    type: 'OFFSCREEN_CAPTURE_START',
    tapeId: tape.id,
    streamId,
    displayMedia: input.displayMedia === true,
  }).catch((error: unknown) => ({ ok: false, error: error instanceof Error ? error.message : String(error) }));

  if (!isRecord(response) || response.ok !== true) {
    const failure = response && isRecord(response) && typeof response.code === 'string'
      ? recordingFailure(response.code as RecordingFailure['code'], text(response, 'error'), text(response, 'action'))
      : recordingFailure('internal', text(response, 'error'));
    await patchTape(tape.id, { phase: 'failed', error: failure });
    await refreshIndicator();
    return { ok: false, tape: (await findTape(tape.id)) ?? tape, error: failure };
  }

  const next = await patchTape(tape.id, {
    phase: 'recording',
    startedAt: Date.now(),
    mimeType: typeof response.mimeType === 'string' ? response.mimeType : undefined,
    notice: response.audio === false ? 'Запись без звука: браузер не отдал аудиодорожку вкладки.' : undefined,
  });
  startLimitWatch();
  await refreshIndicator();
  return { ok: true, tape: next ?? tape };
}

export async function pauseTabRecord(tapeId: string, paused: boolean): Promise<TapeState | undefined> {
  const tape = await findTape(tapeId);
  if (!tape) return undefined;
  const now = Date.now();
  const activeMs = currentActiveMs(tape, now);
  const next = await patchTape(tapeId, paused
    ? { phase: 'paused', activeMs, pausedAt: now }
    : { phase: 'recording', activeMs, startedAt: now, pausedAt: undefined });
  if (tape.mode === 'tab') {
    await browser.runtime.sendMessage({ type: 'OFFSCREEN_CAPTURE_PAUSE', tapeId, paused }).catch(() => undefined);
  } else {
    setHlsPaused(tapeId, paused);
    // Цикл догрузки может жить в offscreen (Chrome): там флаг свой.
    if (tape.taskId) {
      await browser.runtime.sendMessage({ type: 'OFFSCREEN_HLS_PAUSE', taskId: tape.taskId, paused }).catch(() => undefined);
    }
  }
  await refreshIndicator();
  return next;
}

export async function stopTabRecord(tapeId: string, reason: 'user' | 'limit' = 'user', failure?: RecordingFailure): Promise<TapeState | undefined> {
  const tape = await findTape(tapeId);
  if (!tape) return undefined;
  const activeMs = currentActiveMs(tape, Date.now());
  await patchTape(tapeId, { phase: 'finalizing', activeMs });
  await refreshIndicator();

  if (tape.mode === 'hls') return stopHlsRecord(tapeId, reason, failure);

  const response = await browser.runtime.sendMessage({ type: 'OFFSCREEN_CAPTURE_STOP', tapeId, reason }).catch((error: unknown) => ({
    ok: false,
    error: error instanceof Error ? error.message : String(error),
  }));

  if (!isRecord(response) || response.ok !== true || typeof response.objectUrl !== 'string') {
    const code = isRecord(response) && typeof response.code === 'string' ? response.code as RecordingFailure['code'] : 'internal';
    const mapped = failure ?? recordingFailure(code, text(response, 'error'), text(response, 'action'));
    const next = await patchTape(tapeId, { phase: 'failed', error: mapped, activeMs });
    await refreshIndicator();
    return next;
  }

  const size = typeof response.size === 'number' ? response.size : 0;
  const mimeType = typeof response.mimeType === 'string' ? response.mimeType : 'video/webm';
  const filename = filenameFor(tape, mimeType);
  const notice = [text(response, 'notice'), failure?.message].filter(Boolean).join(' ') || undefined;
  try {
    const downloadId = await browser.downloads.download({
      url: response.objectUrl,
      filename,
      conflictAction: 'uniquify',
      saveAs: false,
    });
    const [item] = await browser.downloads.search({ id: downloadId });
    const next = await patchTape(tapeId, {
      phase: 'saved',
      bytes: size || (item?.fileSize ?? 0),
      mimeType,
      filename: item?.filename ?? filename,
      savedPath: item?.filename,
      downloadId,
      notice,
      error: undefined,
      limit: failure?.code === 'too-large' ? 'size' : failure?.code === 'too-long' ? 'time' : undefined,
    });
    await browser.runtime.sendMessage({ type: 'OFFSCREEN_CAPTURE_RELEASE', tapeId }).catch(() => undefined);
    await refreshIndicator();
    return next;
  } catch (error) {
    const mapped = recordingFailure('internal', `Браузер не начал сохранение: ${error instanceof Error ? error.message : String(error)}`);
    const next = await patchTape(tapeId, { phase: 'failed', error: mapped, bytes: size });
    await browser.runtime.sendMessage({ type: 'OFFSCREEN_CAPTURE_RELEASE', tapeId }).catch(() => undefined);
    await refreshIndicator();
    return next;
  }
}

export async function noteTabProgress(input: {
  tapeId: string;
  bytes?: number;
  paused?: boolean;
  mimeType?: string;
}): Promise<void> {
  const tape = await findTape(input.tapeId);
  if (!tape || tape.mode !== 'tab') return;
  const patch: Partial<TapeState> = {};
  if (typeof input.bytes === 'number' && input.bytes >= 0) patch.bytes = input.bytes;
  if (input.mimeType) patch.mimeType = input.mimeType;
  if (typeof input.paused === 'boolean' && input.paused && tape.phase === 'recording') {
    patch.phase = 'paused';
    patch.activeMs = currentActiveMs(tape, Date.now());
    patch.pausedAt = Date.now();
  }
  await patchTape(input.tapeId, patch);
  await refreshIndicator();
}

export async function noteTabEnded(tapeId: string, reason: string): Promise<void> {
  const tape = await findTape(tapeId);
  if (!tape || !isTapeActive(tape)) return;
  await patchTape(tapeId, { notice: reason });
  await stopTabRecord(tapeId);
}

/** HLS-запись: цикл догрузки живёт либо в фоне (event page), либо в offscreen. */
export async function stopHlsRecord(tapeId: string, _reason: 'user' | 'limit' = 'user', failure?: RecordingFailure): Promise<TapeState | undefined> {
  const tape = await findTape(tapeId);
  if (!tape) return undefined;
  const controller = hlsStops.get(tapeId);
  if (controller) controller.abort();
  // В Chrome цикл идёт в offscreen-документе: там свой AbortController,
  // и остановить его можно только сообщением.
  if (tape.taskId) {
    await browser.runtime.sendMessage({ type: 'OFFSCREEN_STOP', taskId: tape.taskId }).catch(() => undefined);
  }
  const next = await patchTape(tapeId, { phase: 'finalizing', activeMs: hlsActiveMs(tapeId, tape.createdAt) });
  await refreshIndicator();
  return next ?? (failure ? { ...tape, error: failure } : tape);
}

const hlsStops = new Map<string, AbortController>();
const hlsPauses = new Map<string, { value: boolean }>();
const hlsClocks = new Map<string, ActiveClock>();

export function registerHlsStop(tapeId: string, controller: AbortController, startedAt = Date.now()): void {
  hlsStops.set(tapeId, controller);
  if (!hlsClocks.has(tapeId)) hlsClocks.set(tapeId, createActiveClock(startedAt));
  startLimitWatch();
}

export function releaseHlsStop(tapeId: string): void {
  hlsStops.delete(tapeId);
  hlsPauses.delete(tapeId);
  hlsClocks.delete(tapeId);
}

export function hlsPauseFlag(tapeId: string): { value: boolean } {
  const existing = hlsPauses.get(tapeId);
  if (existing) return existing;
  const flag = { value: false };
  hlsPauses.set(tapeId, flag);
  if (!hlsClocks.has(tapeId)) hlsClocks.set(tapeId, createActiveClock());
  return flag;
}

/** Активное время HLS-записи: пауза не должна съедать предел длительности. */
export function hlsActiveMs(tapeId: string, startedAt: number): number {
  let clock = hlsClocks.get(tapeId);
  if (!clock) {
    clock = createActiveClock(startedAt);
    hlsClocks.set(tapeId, clock);
  }
  return clock.activeMs();
}

/** Пауза HLS-записи двигает и флаг цикла, и счётчик активного времени. */
export function setHlsPaused(tapeId: string, paused: boolean): void {
  hlsPauseFlag(tapeId).value = paused;
  const clock = hlsClocks.get(tapeId);
  if (!clock) return;
  if (paused) clock.pause();
  else clock.resume();
}

/** Значок и заголовок иконки: запись не должна быть «тихой». */
export async function refreshIndicator(): Promise<void> {
  const tapes = await readTapes();
  const summary = summarizeTapes(tapes);
  const active = tapes.filter(isTapeActive);
  try {
    if (!summary) {
      await browser.action.setBadgeText({ text: '' });
      await browser.action.setTitle({ title: 'Universal Video Detector' });
      return;
    }
    const paused = active.every((tape) => tape.phase === 'paused');
    const label = paused ? 'Пауза' : 'REC';
    await browser.action.setBadgeText({ text: label });
    await browser.action.setBadgeBackgroundColor({ color: paused ? '#b45309' : '#b91c1c' });
    await browser.action.setTitle({ title: summary.title });
  } catch {
    /* Значок недоступен вне обычной вкладки. */
  }
  for (const tape of active) {
    const view = describeTape(tape);
    try {
      await browser.action.setBadgeText({ text: tape.phase === 'paused' ? 'Пауза' : 'REC', tabId: tape.tabId });
      await browser.action.setBadgeBackgroundColor({ color: tape.phase === 'paused' ? '#b45309' : '#b91c1c', tabId: tape.tabId });
      await browser.action.setTitle({ title: view.title, tabId: tape.tabId });
    } catch {
      /* Вкладка могла закрыться. */
    }
  }
}

export async function tapesSnapshot(): Promise<TapeState[]> {
  return readTapes();
}

export async function activeTapeSummary(): Promise<string | null> {
  const summary = summarizeTapes(await readTapes());
  return summary?.title ?? null;
}

export async function tabRecordingFor(tabId: number): Promise<TapeState | undefined> {
  return (await readTapes()).find((tape) => tape.tabId === tabId && isTapeActive(tape));
}

/** Запись для задачи скачивания: UI связывает карточку кандидата с записью. */
export async function tapeForTask(tabId: number, taskId: string): Promise<TapeState | undefined> {
  const tapes = await readTapes();
  return tapes.find((tape) => tape.tabId === tabId && tape.taskId === taskId)
    ?? tapes.find((tape) => tape.tabId === tabId && isTapeActive(tape));
}

export function currentActiveMs(tape: TapeState, now = Date.now()): number {
  if (tape.phase !== 'recording') return Math.max(0, tape.activeMs || 0);
  return Math.max(0, (tape.activeMs || 0) + Math.max(0, now - tape.startedAt));
}

export async function ensureOffscreen(justification: string): Promise<void> {
  const offscreen = offscreenApi();
  if (!offscreen) throw new Error('В этом браузере нет offscreen-документа.');
  if (!(await offscreen.hasDocument())) {
    await offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['BLOBS', 'USER_MEDIA'],
      justification,
    });
  }
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      const pong = await browser.runtime.sendMessage({ type: 'OFFSCREEN_PING' });
      if (isRecord(pong) && pong.ok === true) return;
    } catch {
      /* Документ ещё поднимается. */
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('Документ записи не ответил.');
}

function filenameFor(tape: TapeState, mimeType: string): string {
  const base = (tape.tabTitle || 'record').replace(/[^\p{L}\p{N}._-]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'record';
  const stamp = new Date(tape.createdAt);
  const pad = (value: number): string => String(value).padStart(2, '0');
  const suffix = `${stamp.getFullYear()}-${pad(stamp.getMonth() + 1)}-${pad(stamp.getDate())}_${pad(stamp.getHours())}-${pad(stamp.getMinutes())}-${pad(stamp.getSeconds())}`;
  return `${base}_${suffix}.${extensionForMime(mimeType)}`;
}

function captureFailure(error: unknown): RecordingFailure {
  const message = error instanceof Error ? error.message : String(error);
  if (/not invoked|activeTab|permission/i.test(message)) return recordingFailure('not-invoked', message);
  if (/cannot capture|chrome:\/\/|extension page|InvalidState/i.test(message)) return recordingFailure('restricted-url', message);
  return recordingFailure('denied', message);
}

function text(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) return undefined;
  const field = value[key];
  return typeof field === 'string' && field ? field : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function newTapeId(): string {
  return `rec-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export { findTape, patchTape };
