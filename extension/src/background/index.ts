import browser from 'webextension-polyfill';
import { buildDiagnosticReport } from '../common/report';
import { formatBytes } from '../common/format';
import type { AudioTrack, Candidate, DetectionOrigin, DownloadTask, NetworkObservation, RawObservation, ScanBatch, SubtitleTrack, TabSession, Variant } from '../common/types';
import { filenameFor, filenameForAssembled, hostPermissionPattern, isWebPageUrl, originOf } from '../common/url-utils';
import { editorPageUrl } from '../common/site-sources';
import {
  applyBatch,
  applyFullLoad,
  applyNetwork,
  applyHookBatch,
  applySpaNavigation,
  clearPermissionGap,
  createSession,
  finalizeSession,
  findCandidate,
  rememberPermissionGap,
  visibleCandidates,
} from '../discovery/candidate-manager';
import { classifyUrl } from '../discovery/url-classifier';
import { applySiteImport, removeSiteImports } from '../discovery/site-import-detect';
import { SiteImportService } from './site-import';
import {
  readSiteImportSettings,
  writeSiteImportSettings,
  hasCompanionPermission,
  dropCompanionPermission,
} from '../common/settings';
import { fullFileSize, sniffMedia } from '../discovery/media-sniff';
import { assembleHls } from '../discovery/hls-assemble';
import { canStreamToDisk, openDiskStream } from './stream-store';
import { isShortFile, readWholeFile, WholeFileError, type ReadWholeFileReport } from './whole-file';
import { hiddenResponseFailure } from '../common/download-errors';
import { DownloadQueue, QueueDropped } from './download-queue';
import { readDownloadSettings, writeDownloadSettings } from './download-settings-store';
import type { DownloadSettings } from '../common/download-settings';
import { applySaveStatus } from '../common/download-status';
import {
  createTape,
  isTapeActive,
  maxBytesFor,
  maxSecondsFor,
  recordingFailure,
  restrictUrlReason,
  RECORDING_ERRORS,
  type RecordingFailure,
  type TapeState,
} from '../common/recording';
import { findTape, patchTape, readTapes, upsertTape } from './tape-store';
import {
  noteTabEnded,
  noteTabProgress,
  pauseTabRecord,
  refreshIndicator,
  registerHlsStop,
  releaseHlsStop,
  registerLocalTape,
  startTabRecord,
  stopTabRecord,
  tapesSnapshot,
  hlsActiveMs,
  hlsPauseFlag,
} from './record-manager';

const localStops = new Map<string, AbortController>();
let eventHolders = 0;
let eventPulse: ReturnType<typeof setInterval> | undefined;

const siteImport = new SiteImportService({
  readSettings: readSiteImportSettings,
  mutate: (tabId, fn) => mutate(tabId, fn),
  load: (tabId) => load(tabId),
  findCandidate: (session, id) => findCandidate(session, id),
  newTaskId,
  scheduleProgressPoll: () => scheduleProgressPoll(),
});

const cache = new Map<number, TabSession>();
let chain: Promise<unknown> = Promise.resolve();
let lastTargetTabId: number | null = null;
let panelWindowId: number | null = null;
/** Общий предел одновременно качаемых файлов; значение приходит из настроек. */
const downloadQueue = new DownloadQueue(2);
const listenerFlags = { before: false, headers: false, completed: false, error: false, redirect: false };
const networkQueue: NetworkObservation[] = [];
let networkTimer: ReturnType<typeof setTimeout> | undefined;

function serial<T>(job: () => Promise<T>): Promise<T> {
  const run = chain.then(job, job);
  chain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function storageKey(tabId: number): string {
  return `tab:${tabId}`;
}

async function load(tabId: number): Promise<TabSession> {
  const cached = cache.get(tabId);
  if (cached) return cached;
  try {
    const stored = await browser.storage.session.get(storageKey(tabId));
    const value = stored[storageKey(tabId)];
    if (value && typeof value === 'object') {
      const session = value as TabSession;
      cache.set(tabId, session);
      return session;
    }
  } catch (error) {
    console.warn('Не удалось прочитать session storage', error);
  }
  const created = createSession(tabId);
  cache.set(tabId, created);
  return created;
}

async function save(session: TabSession): Promise<void> {
  cache.set(session.tabId, session);
  try {
    await browser.storage.session.set({ [storageKey(session.tabId)]: JSON.parse(JSON.stringify(session)) as TabSession });
  } catch (error) {
    console.warn('Не удалось записать session storage', error);
  }
}

async function mutate(tabId: number, fn: (session: TabSession) => void | Promise<void>): Promise<TabSession> {
  return serial(async () => {
    const session = await load(tabId);
    await fn(session);
    finalizeSession(session);
    await save(session);
    await updateBadge(session);
    return session;
  });
}

async function updateBadge(session: TabSession): Promise<void> {
  const count = visibleCandidates(session).length;
  try {
    await browser.action.setBadgeText({ text: count > 0 ? String(Math.min(count, 999)) : '', tabId: session.tabId });
    await browser.action.setBadgeBackgroundColor({ color: '#0f766e', tabId: session.tabId });
  } catch {
    /* Значок недоступен вне обычной вкладки. */
  }
}

function headerValue(headers: browser.WebRequest.HttpHeaders | undefined, name: string): string | undefined {
  return headers?.find((header) => header.name?.toLowerCase() === name.toLowerCase())?.value;
}

function filenameFromDisposition(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(value);
  if (encoded?.[1]) {
    try {
      return decodeURIComponent(encoded[1]);
    } catch {
      return encoded[1];
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(value);
  return plain?.[1];
}

function consider(details: {
  url: string;
  tabId: number;
  frameId?: number;
  statusCode?: number;
  responseHeaders?: browser.WebRequest.HttpHeaders;
  error?: string;
  redirectUrl?: string;
}): void {
  if (details.tabId < 0 || !/^https?:/i.test(details.url)) return;
  const mime = headerValue(details.responseHeaders, 'content-type')?.split(';', 1)[0]?.trim();
  const expired = (headerValue(details.responseHeaders, 'x-link-expired') || '').toLowerCase() === 'true';
  const targetRelevant = details.redirectUrl ? classifyUrl(details.redirectUrl, mime || '').relevant : false;
  if (!classifyUrl(details.url, mime || '').relevant && !targetRelevant && !expired && !details.error) return;
  const size = fullFileSize(details.statusCode, headerValue(details.responseHeaders, 'content-range'), headerValue(details.responseHeaders, 'content-length'));
  networkQueue.push({
    tabId: details.tabId,
    frameId: details.frameId ?? 0,
    url: details.url,
    mimeType: mime,
    httpStatus: details.statusCode,
    error: details.error,
    redirectUrl: details.redirectUrl,
    contentLength: size,
    linkExpired: expired,
    filenameHint: filenameFromDisposition(headerValue(details.responseHeaders, 'content-disposition')),
  });
  if (!networkTimer) networkTimer = setTimeout(() => void flushNetwork(), 300);
}

async function flushNetwork(): Promise<void> {
  networkTimer = undefined;
  const batch = networkQueue.splice(0, networkQueue.length);
  const grouped = new Map<number, NetworkObservation[]>();
  for (const event of batch) {
    grouped.set(event.tabId, [...(grouped.get(event.tabId) ?? []), event]);
  }
  for (const [tabId, events] of grouped) {
    await mutate(tabId, async (session) => {
      for (const event of events) {
        applyNetwork(session, event);
        if (!event.redirectUrl) continue;
        const target = originOf(event.redirectUrl);
        const source = originOf(event.url);
        if (!target || target === source) continue;
        const allowed = await browser.permissions.contains({ origins: [hostPermissionPattern(target)] }).catch(() => false);
        if (allowed) clearPermissionGap(session, target);
        else rememberPermissionGap(session, target, `Поток перенаправляет на ${target}, а разрешения на этот домен нет.`);
      }
    });
  }
}

function pinPanel(): void {
  const chromeApi = (globalThis as { chrome?: { sidePanel?: {
    setPanelBehavior: (options: { openPanelOnActionClick: boolean }) => Promise<void>;
    setOptions: (options: { enabled?: boolean; tabId?: number; path?: string }) => Promise<void>;
    open: (options: { tabId?: number; windowId?: number }) => Promise<void>;
  } } }).chrome;
  const sidePanel = chromeApi?.sidePanel;
  if (sidePanel?.setOptions && sidePanel.open) {
    void sidePanel.setOptions({ enabled: false }).catch(() => undefined);
    void sidePanel.setPanelBehavior?.({ openPanelOnActionClick: false }).catch(() => undefined);
    browser.action.onClicked.addListener((tab) => {
      if (tab.id == null || tab.windowId == null) return;
      panelWindowId = tab.windowId;
      void sidePanel.setOptions({ tabId: tab.id, path: 'popup.html', enabled: true })
        .then(() => sidePanel.open({ tabId: tab.id }))
        .catch((error: unknown) => console.warn('Боковая панель не открылась', error));
    });
    return;
  }
  try {
    browser.action.onClicked.addListener(() => {
      const sidebar = (browser as unknown as { sidebarAction?: { open: () => Promise<void>; toggle: () => Promise<void> } }).sidebarAction;
      if (sidebar?.open) void sidebar.open().catch(() => sidebar.toggle?.());
      else void sidebar?.toggle?.();
    });
  } catch (error) {
    console.warn('Боковая панель недоступна', error);
  }
}

function attachNetworkObservers(): void {
  const filter: browser.WebRequest.RequestFilter = { urls: ['http://*/*', 'https://*/*'] };
  if (!listenerFlags.before) {
    try {
      browser.webRequest.onBeforeRequest.addListener((details) => consider(details), filter);
      listenerFlags.before = true;
    } catch (error) {
      console.warn('onBeforeRequest недоступен', error);
    }
  }
  if (!listenerFlags.headers) {
    try {
      browser.webRequest.onHeadersReceived.addListener((details) => consider(details), filter, ['responseHeaders']);
      listenerFlags.headers = true;
    } catch (error) {
      console.warn('onHeadersReceived недоступен', error);
    }
  }
  if (!listenerFlags.completed) {
    try {
      browser.webRequest.onCompleted.addListener((details) => consider(details), filter);
      listenerFlags.completed = true;
    } catch (error) {
      console.warn('onCompleted недоступен', error);
    }
  }
  if (!listenerFlags.error) {
    try {
      browser.webRequest.onErrorOccurred.addListener((details) => consider(details), filter);
      listenerFlags.error = true;
    } catch (error) {
      console.warn('onErrorOccurred недоступен', error);
    }
  }
  if (!listenerFlags.redirect) {
    try {
      browser.webRequest.onBeforeRedirect.addListener((details) => consider(details), filter, ['responseHeaders']);
      listenerFlags.redirect = true;
    } catch (error) {
      console.warn('onBeforeRedirect недоступен', error);
    }
  }
}

try {
  browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
    void handleMessage(message, sender)
      .then((response) => sendResponse(response))
      .catch((error: unknown) => {
        sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) });
      });
    return true;
  });
} catch (error) {
  console.warn('runtime.onMessage недоступен', error);
}

attachNetworkObservers();
pinPanel();
try {
  browser.permissions.onAdded.addListener(() => {
    attachNetworkObservers();
    void syncContentScripts();
  });
} catch (error) {
  console.warn('permissions.onAdded недоступен', error);
}

try {
  browser.tabs.onRemoved.addListener((tabId) => {
    cache.delete(tabId);
    if (lastTargetTabId === tabId) lastTargetTabId = null;
    void browser.storage.session.remove(storageKey(tabId)).catch(() => undefined);
    void stopTapesForClosedTab(tabId);
  });
} catch (error) {
  console.warn('tabs.onRemoved недоступен', error);
}

/** Вкладку закрыли во время записи: спасаем то, что уже записано, и не оставляем «висящий» индикатор. */
async function stopTapesForClosedTab(tabId: number): Promise<void> {
  try {
    const tapes = (await readTapes()).filter((tape) => tape.tabId === tabId && isTapeActive(tape));
    for (const tape of tapes) {
      if (tape.mode === 'tab') {
        await patchTape(tape.id, { notice: 'Вкладка закрылась: запись остановлена.' });
      }
      await stopTabRecord(tape.id);
    }
    await refreshIndicator();
  } catch (error) {
    console.warn('Не удалось остановить запись закрытой вкладки', error);
  }
}

try {
  browser.tabs.onActivated.addListener((info) => {
    void browser.tabs.get(info.tabId).then((tab) => {
      if (!isWebPageUrl(tab.url) || tab.id == null) return;
      lastTargetTabId = tab.id;
      void browser.storage.session.set({ lastTargetTabId: tab.id }).catch(() => undefined);
      if (panelWindowId != null && info.windowId === panelWindowId) {
        const sidePanel = (globalThis as { chrome?: { sidePanel?: { setOptions: (options: { enabled?: boolean; tabId?: number; path?: string }) => Promise<void> } } }).chrome?.sidePanel;
        void sidePanel?.setOptions({ tabId: tab.id, path: 'popup.html', enabled: true }).catch(() => undefined);
      }
    }).catch(() => undefined);
  });
} catch (error) {
  console.warn('tabs.onActivated недоступен', error);
}

try {
  browser.downloads.onChanged.addListener((delta) => {
  void serial(async () => {
    await ensureCache();
    for (const session of cache.values()) {
      const task = session.downloads.find((item) => item.browserDownloadId === delta.id);
      if (!task || task.state === 'completed' || task.state === 'failed') continue;
      const [item] = await browser.downloads.search({ id: delta.id });
      if (!item) continue;
      const next = applyDownloadSnapshot(task, item);
      if (next === 'failed' && task.expectedBytes && task.bytesReceived && isShortFile(task.bytesReceived, task.expectedBytes)) {
        void browser.downloads.removeFile(delta.id).catch(() => undefined);
      }
      if (!next) continue;
      if (next === 'completed') {
        const candidate = findCandidate(session, task.candidateId);
        if (candidate) candidate.validation = 'valid';
      }
      task.updatedAt = Date.now();
      finalizeSession(session);
      await save(session);
    }
  });
  scheduleProgressPoll();
});
} catch (error) {
  console.warn('downloads.onChanged недоступен', error);
}

void syncContentScripts();

async function ensureCache(): Promise<void> {
  if (cache.size > 0) return;
  try {
    const all = await browser.storage.session.get(null);
    for (const [key, value] of Object.entries(all)) {
      if (!key.startsWith('tab:') || !value || typeof value !== 'object') continue;
      const session = value as TabSession;
      if (typeof session.tabId === 'number') cache.set(session.tabId, session);
    }
  } catch {
    /* Память останется пустой до следующего сканирования. */
  }
}

async function openEditorBeside(tabId: number | null, source = '', notice = ''): Promise<Record<string, unknown>> {
  const url = editorPageUrl(browser.runtime.getURL('editor/index.html'), source, notice);
  try {
    const tab = tabId != null ? await browser.tabs.get(tabId) : undefined;
    const current = tab?.windowId != null ? await browser.windows.get(tab.windowId) : undefined;
    const width = 1180;
    const height = Math.max(680, Math.min(current?.height ?? 860, 1100));
    const screenLeft = current?.left ?? 0;
    const screenWidth = current?.width ?? 1200;
    const toTheLeft = screenLeft - width - 12;
    const left = toTheLeft >= 0 ? toTheLeft : screenLeft + screenWidth + 12;
    await browser.windows.create({
      url,
      type: 'popup',
      width,
      height,
      left: Math.round(left),
      top: Math.round(current?.top ?? 40),
    });
    return { ok: true };
  } catch {
    try {
      await browser.tabs.create({ url });
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Не удалось открыть редактор.' };
    }
  }
}

async function handleMessage(message: unknown, sender: browser.Runtime.MessageSender): Promise<Record<string, unknown>> {
  if (!isRecord(message) || typeof message.type !== 'string') return { ok: false, error: 'Неизвестное сообщение.' };
  switch (message.type) {
    case 'TAB_RECORD_STARTED': {
      const tapeId = typeof message.tapeId === 'string' ? message.tapeId : '';
      if (tapeId) await patchTape(tapeId, { phase: 'recording', startedAt: Date.now() });
      await refreshIndicator();
      return { ok: true };
    }
    case 'TAB_RECORD_PROGRESS': {
      await noteTabProgress({
        tapeId: typeof message.tapeId === 'string' ? message.tapeId : '',
        bytes: typeof message.bytes === 'number' ? message.bytes : undefined,
        paused: typeof message.paused === 'boolean' ? message.paused : undefined,
        mimeType: typeof message.mimeType === 'string' ? message.mimeType : undefined,
      });
      return { ok: true };
    }
    case 'TAB_RECORD_ENDED': {
      await noteTabEnded(
        typeof message.tapeId === 'string' ? message.tapeId : '',
        typeof message.reason === 'string' ? message.reason : 'Поток вкладки закрылся.',
      );
      return { ok: true };
    }
    case 'TAB_RECORD_LOCAL_SAVED': {
      const tapeId = typeof message.tapeId === 'string' ? message.tapeId : '';
      if (!tapeId) return { ok: true };
      const existing = await findTape(tapeId);
      if (existing) {
        await patchTape(tapeId, {
          phase: 'saved',
          bytes: typeof message.bytes === 'number' ? message.bytes : existing.bytes,
          filename: typeof message.filename === 'string' ? message.filename : existing.filename,
          notice: typeof message.notice === 'string' ? message.notice : existing.notice,
          activeMs: typeof message.activeMs === 'number' ? message.activeMs : existing.activeMs,
        });
      }
      await refreshIndicator();
      return { ok: true };
    }
    case 'HLS_RECORD_TICK': {      const tapeId = typeof message.tapeId === 'string' ? message.tapeId : '';
      const tabId = typeof message.tabId === 'number' ? message.tabId : null;
      const taskId = typeof message.taskId === 'string' ? message.taskId : '';
      if (tapeId) {
        await patchTape(tapeId, {
          bytes: typeof message.bytes === 'number' ? message.bytes : undefined,
          segments: typeof message.segments === 'number' ? message.segments : undefined,
        });
        await refreshIndicator();
      }
      if (tabId != null && taskId) {
        await updateDownload(tabId, taskId, (currentTask) => {
          if (currentTask.state === 'failed' || currentTask.state === 'completed') return;
          if (typeof message.bytes === 'number') currentTask.bytesReceived = message.bytes;
          if (typeof message.segments === 'number') currentTask.segmentDone = message.segments;
          currentTask.updatedAt = Date.now();
        });
      }
      return { ok: true };
    }
    case 'HAS_ORIGIN': {
      const origin = typeof message.origin === 'string' ? message.origin : '';
      const allowed = origin ? await browser.permissions.contains({ origins: [hostPermissionPattern(origin)] }).catch(() => false) : false;
      return { ok: true, allowed };
    }
    case 'FULL_LOAD': {
      if (sender.frameId !== 0 || sender.tab?.id == null) return { ok: true, ignored: true };
      const timeOrigin = typeof message.timeOrigin === 'number' ? message.timeOrigin : Date.now();
      await mutate(sender.tab.id, (current) => {
        applyFullLoad(current, timeOrigin);
        if (typeof message.pageUrl === 'string') current.pageUrl = message.pageUrl;
      });
      return { ok: true };
    }
    case 'SCAN_BATCH': {
      if (sender.tab?.id == null || !isScanBatch(message.batch)) return { ok: false, error: 'Нет вкладки или пакет сканирования повреждён.' };
      await mutate(sender.tab.id, (current) => {
        applyBatch(current, message.batch as ScanBatch, sender.frameId ?? 0);
      });
      return { ok: true };
    }
    case 'HOOK_BATCH': {
      if (sender.tab?.id == null || !Array.isArray(message.observations)) return { ok: false, error: 'Нет вкладки или пакет перехвата пуст.' };
      const observations = message.observations.map(sanitizeObservation).filter((item): item is RawObservation => item != null).slice(0, 40);
      if (observations.length === 0) return { ok: true, ignored: true };
      const pageUrl = typeof message.pageUrl === 'string' ? message.pageUrl : '';
      const frameUrl = typeof message.frameUrl === 'string' ? message.frameUrl : pageUrl;
      await mutate(sender.tab.id, (current) => {
        applyHookBatch(current, observations, sender.frameId ?? 0, frameUrl, pageUrl);
      });
      return { ok: true };
    }
    case 'SPA_NAVIGATION': {
      if (sender.tab?.id == null || (sender.frameId ?? 0) !== 0) return { ok: true, ignored: true };
      const href = typeof message.href === 'string' ? message.href : '';
      await mutate(sender.tab.id, (current) => applySpaNavigation(current, href));
      return { ok: true };
    }
    case 'RESOLVE_TAB':
      return {
        ok: true,
        tabId: await resolveTabId(typeof message.windowId === 'number' ? message.windowId : undefined),
      };
    case 'GET_STATE': {
      const tabId = typeof message.tabId === 'number' ? message.tabId : await resolveTabId();
      if (tabId == null) return { ok: false, error: 'Откройте вкладку с сайтом.' };
      const settings = await readSiteImportSettings();
      const session = await load(tabId);
      const pageUrl = typeof message.pageUrl === 'string' ? message.pageUrl : (session.pageUrl || '');
      const hasPageCandidate = session.candidates.some((candidate) => candidate.sourceType === 'page');
      const currentPageCandidate = Boolean(
        pageUrl && session.candidates.some((candidate) => candidate.sourceType === 'page' && candidate.importUrl === pageUrl),
      );
      if (settings.enabled && pageUrl && !currentPageCandidate) {
        await mutate(tabId, (current) => {
          applySiteImport(current, pageUrl, current.documentTitle);
        });
      } else if (!settings.enabled && hasPageCandidate) {
        await mutate(tabId, (current) => removeSiteImports(current));
      }
      const companionBusy = session.downloads.some(
        (task) => task.companionJobId && (task.state === 'downloading' || task.state === 'assembling' || task.state === 'verifying'),
      );
      if (settings.enabled && companionBusy) await siteImport.sync(tabId);
      return { ok: true, tabId, session: await load(tabId), tab: await tabSummary(tabId), siteImportEnabled: settings.enabled };
    }
    case 'MONITOR_ORIGIN': {
      const origin = typeof message.origin === 'string' ? message.origin : '';
      const tabId = typeof message.tabId === 'number' ? message.tabId : undefined;
      if (!origin) return { ok: false, error: 'Неизвестный сайт.' };
      await registerOrigin(hostPermissionPattern(origin));
      attachNetworkObservers();
      if (tabId != null) await mutate(tabId, (current) => clearPermissionGap(current, origin));
      if (message.reload === true && tabId != null) await browser.tabs.reload(tabId);
      else if (tabId != null) {
        const error = await inject(tabId);
        if (error) return { ok: false, error };
      }
      return { ok: true, tabId };
    }
    case 'INJECT_AND_SCAN': {
      const tabId = typeof message.tabId === 'number' ? message.tabId : await resolveTabId();
      if (tabId == null) return { ok: false, error: 'Нет вкладки для сканирования.' };
      const error = await inject(tabId);
      if (error) return { ok: false, error };
      return { ok: true, tabId, session: await load(tabId) };
    }
    case 'DOWNLOAD_PROGRESS': {
      const progressTabId = typeof message.tabId === 'number' ? message.tabId : null;
      const progressTaskId = typeof message.taskId === 'string' ? message.taskId : '';
      const received = typeof message.received === 'number' ? message.received : 0;
      const total = typeof message.total === 'number' ? message.total : undefined;
      if (progressTabId == null || !progressTaskId) return { ok: false };
      await updateDownload(progressTabId, progressTaskId, (currentTask) => {
        if (message.phase === 'segments') {
          currentTask.state = currentTask.state === 'failed' || currentTask.state === 'completed' ? currentTask.state : 'assembling';
          currentTask.segmentDone = received;
          if (total && total > 0) currentTask.segmentTotal = total;
          currentTask.updatedAt = Date.now();
          return;
        }
        currentTask.state = currentTask.state === 'failed' || currentTask.state === 'completed' ? currentTask.state : 'downloading';
        currentTask.bytesReceived = received;
        if (total && total > 0) {
          currentTask.totalBytes = total;
          currentTask.expectedBytes = total;
        }
        currentTask.updatedAt = Date.now();
      });
      return { ok: true };
    }
    case 'DOWNLOAD_HLS': {
      const tabId = typeof message.tabId === 'number' ? message.tabId : null;
      const candidateId = typeof message.candidateId === 'string' ? message.candidateId : '';
      const variantUrl = typeof message.variantUrl === 'string' ? message.variantUrl : undefined;
      if (tabId == null || !candidateId) return { ok: false, error: 'Не выбран источник.' };
      const task = await downloadHls(tabId, candidateId, variantUrl);
      return { ok: task.state !== 'failed' && task.state !== 'unsupported', task, session: await load(tabId) };
    }
    case 'STOP_HLS': {
      const tabId = typeof message.tabId === 'number' ? message.tabId : null;
      const taskId = typeof message.taskId === 'string' ? message.taskId : '';
      if (tabId == null || !taskId) return { ok: false, error: 'Нет записи, которую можно остановить.' };
      const task = (await load(tabId)).downloads.find((item) => item.id === taskId);
      if (task?.tapeId) {
        const tape = await stopTabRecord(task.tapeId);
        return { ok: true, tape, tapes: await tapesSnapshot(), session: await load(tabId) };
      }
      const local = localStops.get(taskId);
      if (local) local.abort();
      else {
        await ensureOffscreen();
        await browser.runtime.sendMessage({ type: 'OFFSCREEN_STOP', taskId }).catch(() => undefined);
      }
      return { ok: true, session: await load(tabId) };
    }
    case 'CANCEL_DOWNLOAD': {
      const tabId = typeof message.tabId === 'number' ? message.tabId : null;
      const taskId = typeof message.taskId === 'string' ? message.taskId : '';
      if (tabId == null || !taskId) return { ok: false, error: 'Нет загрузки, которую можно остановить.' };
      const queued = downloadQueue.cancel(taskId);
      const stop = directStops.get(taskId) ?? assembleStops.get(taskId);
      stop?.abort();
      // Документ сохранения закрываем, только если он уже открыт: создавать
      // его ради отмены — лишняя работа и лишняя память.
      void cancelInOffscreen(taskId);
      await updateDownload(tabId, taskId, (currentTask) => {
        if (currentTask.state === 'completed' || currentTask.state === 'failed' || currentTask.state === 'cancelled') return;
        currentTask.state = 'cancelled';
        currentTask.error = 'Скачивание отменено.';
        currentTask.action = 'Нажмите «Скачать» ещё раз, если файл нужен.';
        currentTask.updatedAt = Date.now();
      });
      return { ok: true, cancelled: queued || Boolean(stop), session: await load(tabId) };
    }
    case 'RECORD_TAB_START': {
      const tabId = typeof message.tabId === 'number' ? message.tabId : await resolveTabId();
      if (tabId == null) return { ok: false, error: 'Откройте вкладку с видео.' };
      const tab = await tabSummary(tabId);
      const result = await startTabRecord({
        tabId,
        tabTitle: tab.title,
        pageUrl: tab.url,
        streamId: typeof message.streamId === 'string' ? message.streamId : undefined,
        displayMedia: message.displayMedia === true,
      });
      return {
        ok: result.ok,
        tape: result.tape,
        tapes: await tapesSnapshot(),
        error: result.error?.message,
        action: result.error?.action,
        code: result.error?.code,
      };
    }
    case 'RECORD_TAB_LOCAL': {
      const tabId = typeof message.tabId === 'number' ? message.tabId : await resolveTabId();
      if (tabId == null) return { ok: false, error: 'Откройте вкладку с видео.', code: 'restricted-url' };
      const tab = await tabSummary(tabId);
      if (!tab.url) {
        return {
          ok: false,
          error: 'Эту вкладку браузер не отдаёт в захват.',
          action: 'Откройте обычную http(s)-страницу с видео: служебные страницы и вкладки расширения не захватываются.',
          code: 'restricted-url',
        };
      }
      const restricted = restrictUrlReason(tab.url);
      if (restricted) return { ok: false, error: restricted.message, action: restricted.action, code: restricted.code };
      const tape = await registerLocalTape({ tabId, tabTitle: tab.title, pageUrl: tab.url });
      return { ok: true, tape, tapes: await tapesSnapshot() };
    }
    case 'RECORD_TAB_PAUSE': {
      const tapeId = typeof message.tapeId === 'string' ? message.tapeId : '';
      if (!tapeId) return { ok: false, error: 'Нет записи.' };
      const tape = await pauseTabRecord(tapeId, message.paused === true);
      return { ok: Boolean(tape), tape, tapes: await tapesSnapshot() };
    }
    case 'RECORD_TAB_STOP': {
      const tapeId = typeof message.tapeId === 'string' ? message.tapeId : '';
      if (!tapeId) return { ok: false, error: 'Нет записи.' };
      if (!(await findTape(tapeId))) return { ok: false, error: 'Запись не найдена.' };
      // Обе ветки идут через один остановщик: он сам выбирает путь по mode.
      const tape = await stopTabRecord(tapeId);
      return { ok: Boolean(tape), tape, tapes: await tapesSnapshot() };
    }
    case 'RECORD_START_HLS': {
      const tabId = typeof message.tabId === 'number' ? message.tabId : await resolveTabId();
      const candidateId = typeof message.candidateId === 'string' ? message.candidateId : '';
      const variantUrl = typeof message.variantUrl === 'string' ? message.variantUrl : undefined;
      if (tabId == null || !candidateId) return { ok: false, error: 'Не выбран источник.' };
      const task = await downloadHls(tabId, candidateId, variantUrl);
      const tape = task.tapeId ? await findTape(task.tapeId) : undefined;
      return {
        ok: task.state !== 'failed' && task.state !== 'unsupported',
        tape,
        task,
        tapes: await tapesSnapshot(),
        session: await load(tabId),
        error: task.error,
        action: task.action,
      };
    }
    case 'RECORD_TAPE_STOP': {
      const tapeId = typeof message.tapeId === 'string' ? message.tapeId : '';
      if (!tapeId) return { ok: false, error: 'Нет записи.' };
      const tape = await stopTabRecord(tapeId);
      return { ok: Boolean(tape), tape, tapes: await tapesSnapshot() };
    }
    case 'RECORD_TAPE_PAUSE': {
      const tapeId = typeof message.tapeId === 'string' ? message.tapeId : '';
      if (!tapeId) return { ok: false, error: 'Нет записи.' };
      const tape = await pauseTabRecord(tapeId, message.paused === true);
      return { ok: Boolean(tape), tape, tapes: await tapesSnapshot() };
    }
    case 'GET_TAPES': {
      return { ok: true, tapes: await tapesSnapshot(), captureSupported: typeof URL.createObjectURL === 'function' };
    }
    case 'ASSEMBLE_READY': {
      const tabId = typeof message.tabId === 'number' ? message.tabId : null;
      const taskId = typeof message.taskId === 'string' ? message.taskId : '';
      const tapeId = typeof message.tapeId === 'string' ? message.tapeId : '';
      if (tapeId && message.ok !== true) {
        await patchTape(tapeId, {
          phase: 'failed',
          error: recordingFailure(
            typeof message.code === 'string' && message.code in RECORDING_ERRORS ? message.code as RecordingFailure['code'] : 'internal',
            typeof message.error === 'string' ? message.error : 'Запись не сохранилась.',
            typeof message.action === 'string' ? message.action : 'Нажмите «Повторить запись».',
          ),
        });
        await refreshIndicator();
      }
      if (tabId == null || !taskId) return { ok: false };
      if (message.ok !== true || typeof message.objectUrl !== 'string') {
        await updateDownload(tabId, taskId, (currentTask) => {
          currentTask.state = 'failed';
          currentTask.error = typeof message.error === 'string' ? message.error : 'Запись не сохранилась.';
          currentTask.action = typeof message.action === 'string' ? message.action : 'Нажмите «Повторить запись».';
          currentTask.updatedAt = Date.now();
        });
        return { ok: true };
      }
      const objectUrl = message.objectUrl;
      try {
        await deliverObjectUrl({
          tabId,
          taskId,
          objectUrl,
          filename: typeof message.filename === 'string' ? message.filename : undefined,
          size: typeof message.size === 'number' ? message.size : 0,
          notice: typeof message.notice === 'string' ? message.notice : undefined,
          revoke: async () => {
            await browser.runtime.sendMessage({ type: 'OFFSCREEN_REVOKE', url: objectUrl }).catch(() => undefined);
          },
        });
        if (tapeId) {
          await patchTape(tapeId, {
            phase: 'saved',
            bytes: typeof message.size === 'number' ? message.size : undefined,
            filename: typeof message.filename === 'string' ? message.filename : undefined,
            notice: typeof message.notice === 'string' ? message.notice : undefined,
            limit: message.limit === 'time' || message.limit === 'size' ? message.limit : undefined,
          });
          await refreshIndicator();
        }
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        await updateDownload(tabId, taskId, (currentTask) => {
          if (currentTask.state === 'completed') return;
          currentTask.state = 'failed';
          currentTask.error = text;
          currentTask.action = 'Нажмите «Повторить запись».';
          currentTask.updatedAt = Date.now();
        });
        if (tapeId) {
          await patchTape(tapeId, { phase: 'failed', error: recordingFailure('internal', text) });
          await refreshIndicator();
        }
      }
      return { ok: true };
    }
    case 'DOWNLOAD_DIRECT': {
      const tabId = typeof message.tabId === 'number' ? message.tabId : null;
      const candidateId = typeof message.candidateId === 'string' ? message.candidateId : '';
      if (tabId == null || !candidateId) return { ok: false, error: 'Не выбран источник.' };
      const task = await downloadDirect(tabId, candidateId);
      return { ok: task.state !== 'failed' && task.state !== 'unsupported', task, session: await load(tabId) };
    }
    case 'GET_REPORT': {
      const tabId = typeof message.tabId === 'number' ? message.tabId : null;
      if (tabId == null) return { ok: false, error: 'Нет вкладки.' };
      return { ok: true, report: buildDiagnosticReport(await load(tabId)) };
    }
    case 'SITE_IMPORT_HEALTH': {
      const outcome = await siteImport.health();
      if (!outcome.ok) return { ok: false, error: outcome.error };
      return { ok: true, health: outcome.value };
    }
    case 'SITE_IMPORT_PROBE': {
      const tabId = typeof message.tabId === 'number' ? message.tabId : null;
      const candidateId = typeof message.candidateId === 'string' ? message.candidateId : '';
      if (tabId == null || !candidateId) return { ok: false, error: { code: 'unsupported-site', detail: 'Нет карточки для проверки.' } };
      const outcome = await siteImport.probe(tabId, candidateId);
      if (!outcome.ok) return { ok: false, error: outcome.error };
      const { ok: _ok, ...rest } = outcome;
      return { ok: true, ...rest };
    }
    case 'SITE_IMPORT_START': {
      const tabId = typeof message.tabId === 'number' ? message.tabId : null;
      const candidateId = typeof message.candidateId === 'string' ? message.candidateId : '';
      const choice = typeof message.choice === 'string' ? message.choice : '';
      if (tabId == null || !candidateId || !choice) return { ok: false, error: { code: 'unknown', detail: 'Не выбрано качество.' } };
      const outcome = await siteImport.start(tabId, candidateId, choice);
      if (!outcome.ok) return { ok: false, error: outcome.error, session: await load(tabId) };
      await siteImport.sync(tabId);
      return { ok: true, task: outcome.task, session: await load(tabId) };
    }
    case 'SITE_IMPORT_SYNC': {
      const tabId = typeof message.tabId === 'number' ? message.tabId : null;
      if (tabId == null) return { ok: false };
      await siteImport.sync(tabId);
      return { ok: true, session: await load(tabId) };
    }
    case 'SITE_IMPORT_CANCEL': {
      const tabId = typeof message.tabId === 'number' ? message.tabId : null;
      const taskId = typeof message.taskId === 'string' ? message.taskId : '';
      if (tabId == null || !taskId) return { ok: false, error: { code: 'unknown', detail: 'Нет задачи для отмены.' } };
      await siteImport.cancel(tabId, taskId);
      return { ok: true, session: await load(tabId) };
    }
    case 'GET_SETTINGS': {
      const local = await browser.storage.local.get('loggingEnabled');
      const perms = await browser.permissions.getAll();
      const importSettings = await readSiteImportSettings();
      return {
        ok: true,
        loggingEnabled: local.loggingEnabled === true,
        origins: perms.origins ?? [],
        siteImport: importSettings,
        download: await readDownloadSettings(),
        companionAllowed: await hasCompanionPermission(),
      };
    }
    case 'SET_DOWNLOAD_SETTINGS': {
      const settings = await writeDownloadSettings({
        connectionsPerFile: typeof message.connectionsPerFile === 'number' ? message.connectionsPerFile : undefined,
        filesAtOnce: typeof message.filesAtOnce === 'number' ? message.filesAtOnce : undefined,
      });
      downloadQueue.setLimit(settings.filesAtOnce);
      return { ok: true, download: settings };
    }
    case 'SET_SITE_IMPORT': {
      const patch: { enabled?: boolean; companionUrl?: string; companionToken?: string } = {};
      if (typeof message.enabled === 'boolean') patch.enabled = message.enabled;
      if (typeof message.companionUrl === 'string') patch.companionUrl = message.companionUrl;
      if (typeof message.companionToken === 'string') patch.companionToken = message.companionToken;
      const next = await writeSiteImportSettings(patch);
      if (!next.enabled) {
        await dropCompanionPermission();
        for (const [tabId, session] of cache) {
          if (session.candidates.some((candidate) => candidate.sourceType === 'page')) {
            await mutate(tabId, (current) => removeSiteImports(current));
          }
        }
      }
      return { ok: true, siteImport: next };
    }
    case 'SET_LOGGING':
      await browser.storage.local.set({ loggingEnabled: message.enabled === true });
      return { ok: true };
    case 'REVOKE_ORIGIN': {
      const origin = typeof message.origin === 'string' ? message.origin : '';
      if (!origin) return { ok: false, error: 'Не указан сайт.' };
      const pattern = hostPermissionPattern(origin);
      await browser.permissions.remove({ origins: [pattern] });
      await unregisterOrigin(pattern);
      return { ok: true };
    }
    case 'CLEAR_DATA':
      cache.clear();
      await browser.storage.session.clear();
      return { ok: true };
    case 'OPEN_EDITOR':
      return openEditorBeside(
        typeof message.tabId === 'number' ? message.tabId : await resolveTabId(),
        typeof message.source === 'string' ? message.source : '',
        message.notice === 'mse' ? 'mse' : '',
      );
    default:
      return { ok: false, error: 'Команда не поддерживается.' };
  }
}

async function downloadDirect(tabId: number, candidateId: string): Promise<DownloadTask> {
  const session = await load(tabId);
  const candidate = findCandidate(session, candidateId);
  const failed = (error: string, action: string, state: DownloadTask['state'] = 'failed'): DownloadTask => ({
    id: newTaskId(),
    candidateId,
    state,
    error,
    action,
    updatedAt: Date.now(),
  });
  if (!candidate?.url) return rememberTask(tabId, failed('Источник больше не найден. Повторите сканирование.', 'Нажмите «Сканировать».'));
  const running = session.downloads.find((item) => item.candidateId === candidateId && (item.state === 'queued' || item.state === 'validating' || item.state === 'downloading' || item.state === 'verifying' || item.state === 'retrying' || item.state === 'assembling'));
  if (running) {
    // `queued` и `validating` переживают только живой фон: после перезапуска
    // service worker очередь пуста, и старая запись не должна блокировать
    // повторное нажатие «Скачать».
    const stale = (running.state === 'queued' || running.state === 'validating') && Date.now() - running.updatedAt >= 12_000;
    if (!stale) return running;
  }
  if (candidate.drm === 'confirmed' || candidate.drm === 'suspected') {
    return rememberTask(tabId, failed('Поток помечен как DRM. Прямая загрузка не предлагается.', 'Расширение не обходит защиту и не запрашивает ключи.', 'unsupported'));
  }
  if (candidate.url.startsWith('blob:')) return downloadPageBlob(tabId, candidate);
  if (candidate.downloadability !== 'direct') {
    return rememberTask(
      tabId,
      failed(
        candidate.sourceType === 'hls' || candidate.sourceType === 'dash'
          ? 'Это манифест потока, а не цельный файл.'
          : 'Для этого источника нет прямой загрузки файла.',
        'Нажмите «Собрать» на карточке HLS. Прямой MP4 или WebM по-прежнему скачивается кнопкой «Скачать».',
        'unsupported',
      ),
    );
  }
  if (candidate.validation === 'expired') {
    return rememberTask(tabId, failed('Ссылка уже просрочена.', 'Запустите воспроизведение ещё раз и скачайте новую ссылку.'));
  }
  const task = failed('', '');
  task.state = 'validating';
  task.error = undefined;
  task.action = undefined;
  await rememberTask(tabId, task);

  const settings = await readDownloadSettings();
  downloadQueue.setLimit(settings.filesAtOnce);
  // Стадию очереди видно в карточке отдельным состоянием, а не только по
  // счётчику «Ещё загрузок»: до этого задача писала «В очереди…» в action,
  // оставаясь в `validating`, и карточка показывала «Проверяем источник».
  if (!downloadQueue.canStartNow) {
    await updateDownload(tabId, task.id, (currentTask) => {
      currentTask.state = 'queued';
      currentTask.action = queueAction(settings.filesAtOnce);
      currentTask.updatedAt = Date.now();
    });
  }

  // Загрузку не ждём в ответе на сообщение: popup живёт 4 секунды и на
  // долгом файле писал «фон не отвечает», хотя загрузка шла нормально.
  // Прогресс и результат приходят через storage.session и DOWNLOAD_PROGRESS.
  void runDirectInQueue(tabId, candidateId, task.id, candidate, settings);
  return (await load(tabId)).downloads.find((item) => item.id === task.id) ?? task;
}

/** Подпись ожидания в очереди: предел берётся из настроек, а не из константы. */
function queueAction(filesAtOnce: number): string {
  const limit = filesAtOnce === 1 ? '1 файла' : `${filesAtOnce} файлов`;
  return `Одновременно качается не больше ${limit} — это предел из настроек. Начнём автоматически, как только освободится место.`;
}

async function runDirectInQueue(
  tabId: number,
  candidateId: string,
  taskId: string,
  candidate: Candidate,
  settings: DownloadSettings,
): Promise<void> {
  try {
    await downloadQueue.run({
      key: taskId,
      run: () => directJob(tabId, candidateId, taskId, candidate, settings),
      onStart: () => {
        void updateDownload(tabId, taskId, (currentTask) => {
          if (currentTask.state !== 'queued') return;
          currentTask.state = 'validating';
          currentTask.action = undefined;
          currentTask.updatedAt = Date.now();
        });
      },
      onDropped: () => {
        void updateDownload(tabId, taskId, (currentTask) => {
          currentTask.state = 'cancelled';
          currentTask.error = 'Скачивание отменено до начала.';
          currentTask.updatedAt = Date.now();
        });
      },
    });
  } catch (error) {
    // Отмена и снятие с очереди уже отражены в задаче.
    if (error instanceof QueueDropped) return;
    const explained = await explainNetworkFailure(tabId, candidate.url, error);
    const message = explained instanceof Error ? explained.message : String(explained);
    const action = explained instanceof WholeFileError ? explained.action : 'Нажмите «Повторить».';
    await updateDownload(tabId, taskId, (currentTask) => {
      if (currentTask.state === 'cancelled' || currentTask.state === 'completed') return;
      currentTask.state = explained instanceof WholeFileError && explained.code === 'too-large' ? 'unsupported' : 'failed';
      currentTask.error = message;
      currentTask.action = action;
      currentTask.updatedAt = Date.now();
    });
  }
}

/**
 * Один проход: проверка содержимого и скачивание — одно и то же чтение.
 * Раньше сначала шла проба `bytes=0-31` (тело выбрасывалось), потом файл
 * качался целиком: сервер получал два запроса, а первые 32 байта — дважды.
 */
async function directJob(tabId: number, candidateId: string, taskId: string, candidate: Candidate, settings: DownloadSettings): Promise<void> {
  const url = candidate.url!;
  const expected = candidate.contentLength && candidate.contentLength > 0 ? candidate.contentLength : undefined;
  await updateDownload(tabId, taskId, (currentTask) => {
    currentTask.state = 'downloading';
    currentTask.error = undefined;
    // Новый проход — новое замечание: старое относится к прошлому ответу сервера.
    delete currentTask.warning;
    currentTask.action = expected
      ? `Качаем несколькими соединениями (до ${settings.connectionsPerFile}).`
      : 'Качаем файл. Число соединений подбирается по ответу сервера.';
    if (expected) {
      currentTask.totalBytes = expected;
      currentTask.expectedBytes = expected;
    }
    currentTask.updatedAt = Date.now();
  });
  if (typeof URL.createObjectURL !== 'function') {
    await saveDirectThroughOffscreen({
      tabId,
      taskId,
      url,
      filename: candidate.title ? filenameFor(candidate.title, url, candidate.mimeType) : undefined,
      mime: candidate.mimeType,
      expectedBytes: expected,
      referrer: candidate.pageUrl,
      connections: settings.connectionsPerFile,
    });
    return;
  }
  const abort = new AbortController();
  directStops.set(taskId, abort);
  let report: ReadWholeFileReport | undefined;
  try {
    const file = await readWholeFile(url, {
      expectedBytes: expected,
      referrer: candidate.pageUrl,
      connections: settings.connectionsPerFile,
      signal: abort.signal,
      onProgress: (received, total) => reportDownloadProgress(tabId, taskId, received, total),
      onReport: (value) => {
        report = value;
      },
    });
    const sniffed = sniffMedia(file.report.head.length > 0 ? file.report.head : file.bytes.subarray(0, 64), report?.mime || candidate.mimeType || '');
    if (!sniffed.ok && !(report?.mime || candidate.mimeType || '').match(/^(video|audio)\//)) {
      throw new WholeFileError(
        sniffed.reason,
        'Проверка содержимого не подтвердила медиафайл. Повторите после начала воспроизведения.',
        'http',
      );
    }
    const mime = sniffed.mime || report?.mime || candidate.mimeType || 'application/octet-stream';
    const filename = filenameFor(candidate.title, url, mime);
    await mutate(tabId, (current) => {
      const live = findCandidate(current, candidateId);
      if (live) {
        live.validation = 'valid';
        if (report?.status) live.httpStatus = report.status;
        if (mime) live.mimeType = mime;
        if (file.total > 0) live.contentLength = file.total;
      }
    });
    await updateDownload(tabId, taskId, (currentTask) => {
      currentTask.filename = filename;
      currentTask.totalBytes = file.total;
      currentTask.expectedBytes = file.total;
      // Подсказка про соединения к готовому файлу больше не относится.
      currentTask.action = undefined;
      // Откат на одно соединение — не ошибка: файл целый. Поэтому текст идёт
      // в `warning`, тем же текстом, что и на offscreen-пути.
      applySaveStatus(currentTask, { ok: true, ranged: report?.ranged });
      currentTask.updatedAt = Date.now();
    });
    await saveBlob(tabId, taskId, file.bytes, filename, mime);
  } catch (error) {
    if (abort.signal.aborted && !(error instanceof WholeFileError)) throw abortedDownload();
    throw error;
  } finally {
    directStops.delete(taskId);
  }
}

/**
 * Safari и Firefox иногда дают загрузку без `URL.createObjectURL` в фоне:
 * тогда файл собирает offscreen-документ. Настройка соединений передаётся ему
 * тем же сообщением, чтобы скорость не зависела от того, где идёт загрузка.
 */
async function saveDirectThroughOffscreen(input: {
  tabId: number;
  taskId: string;
  url: string;
  filename?: string;
  mime?: string;
  expectedBytes?: number;
  referrer?: string;
  connections: number;
}): Promise<void> {
  const result = await saveThroughOffscreen(input);
  if (!result.ok || !result.objectUrl) {
    throw new WholeFileError(
      result.error || 'Не удалось сохранить целый файл.',
      result.action || 'Нажмите «Повторить».',
      result.code === 'too-large' ? 'too-large' : result.code === 'network' ? 'network' : 'http',
    );
  }
  const downloadId = await downloadObjectUrl(result.objectUrl, input.filename);
  const [item] = await browser.downloads.search({ id: downloadId });
  await updateDownload(input.tabId, input.taskId, (currentTask) => {
    currentTask.browserDownloadId = downloadId;
    currentTask.expectedBytes = result.total ?? result.size ?? input.expectedBytes;
    currentTask.bytesReceived = result.size;
    // Подсказка про соединения относилась к процессу, а не к готовому файлу.
    currentTask.action = undefined;
    // Предупреждение приходит из offscreen-ответа: session storage там нет,
    // поэтому без этого переноса причина отката на одно соединение терялась.
    applySaveStatus(currentTask, result);
    if (item) applyDownloadSnapshot(currentTask, item);
    else currentTask.state = 'completed';
    currentTask.updatedAt = Date.now();
  });
  await browser.runtime.sendMessage({ type: 'OFFSCREEN_REVOKE', url: result.objectUrl }).catch(() => undefined);
}

const directStops = new Map<string, AbortController>();
const assembleStops = new Map<string, AbortController>();

/**
 * Сетевой срыв при загрузке с домена, к которому у расширения нет доступа, —
 * почти всегда скрытый отказ сервера: запрос шёл по правилам CORS, а ответ
 * без CORS-заголовков (403 просроченной подписи, 429, 5xx) браузер отдаёт как
 * «NetworkError». Тогда говорим это прямо и показываем в панели кнопку
 * «Разрешить доступ»: с правом на домен браузер покажет настоящий статус.
 */
async function explainNetworkFailure(tabId: number, fallbackUrl: string | undefined, error: unknown): Promise<unknown> {
  if (!(error instanceof WholeFileError) || error.code !== 'network') return error;
  const url = error.url || fallbackUrl || '';
  const origin = originOf(url);
  if (!origin) return error;
  const allowed = await browser.permissions.contains({ origins: [hostPermissionPattern(origin)] }).catch(() => true);
  if (allowed) return error;
  await mutate(tabId, (session) => {
    rememberPermissionGap(session, origin, 'Загрузка файла сорвалась с сетевой ошибкой.', 'download');
  });
  return hiddenResponseFailure(url);
}

function abortedDownload(): WholeFileError {
  return new WholeFileError('Скачивание отменено.', 'Нажмите «Скачать» ещё раз, если файл нужен.', 'aborted');
}

type PageBlob =
  | { ok: true; size: number; type: string; bytes: Uint8Array }
  | { ok: false; reason: 'mse' | 'empty' | 'too-large' | 'not-blob'; size?: number };

function readPageBlob(url: string): Promise<PageBlob> {
  const maxBytes = 512 * 1024 * 1024;
  if (!url.startsWith('blob:')) return Promise.resolve({ ok: false, reason: 'not-blob' });
  return fetch(url)
    .then(async (response) => {
      if (!response.ok) return { ok: false as const, reason: 'mse' as const };
      const blob = await response.blob();
      if (blob.size <= 0) return { ok: false as const, reason: 'empty' as const };
      if (blob.size > maxBytes) return { ok: false as const, reason: 'too-large' as const, size: blob.size };
      return { ok: true as const, size: blob.size, type: blob.type, bytes: new Uint8Array(await blob.arrayBuffer()) };
    })
    .catch(() => ({ ok: false as const, reason: 'mse' as const }));
}

async function downloadPageBlob(tabId: number, candidate: Candidate): Promise<DownloadTask> {
  const failed = (error: string, action: string, state: DownloadTask['state'] = 'failed'): DownloadTask => ({
    id: newTaskId(),
    candidateId: candidate.id,
    state,
    error,
    action,
    updatedAt: Date.now(),
  });
  if (candidate.sourceType === 'media-source') {
    return rememberTask(tabId, failed(
      'В этом blob нет байтов. Плеер использует MediaSource.',
      'Импорт YouTube в этой сборке выключен. Откройте редактор и выберите свой файл.',
      'unsupported',
    ));
  }
  const task = failed('', '');
  task.state = 'downloading';
  task.error = undefined;
  task.action = 'Читаем файл из памяти страницы.';
  task.filename = filenameFor(candidate.title || 'video', undefined, candidate.mimeType);
  await rememberTask(tabId, task);
  let read: PageBlob | undefined;
  try {
    const results = await executeInPage(tabId, candidate.url || '');
    read = results.find((item) => item?.ok) ?? results.find((item) => item && !item.ok);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await updateDownload(tabId, task.id, (current) => {
      current.state = 'failed';
      current.error = `Страница не отдала blob: ${message}`;
      current.action = 'Оставьте вкладку открытой и нажмите «Повторить».';
      current.updatedAt = Date.now();
    });
    return (await load(tabId)).downloads.find((item) => item.id === task.id) ?? task;
  }
  if (!read || !read.ok) {
    const reason = read?.reason;
    const error = reason === 'too-large'
      ? 'Файл в памяти больше 512 МБ. Расширение не может протащить его целиком.'
      : reason === 'empty'
        ? 'Blob пустой.'
        : 'В этом blob нет байтов. Плеер использует MediaSource, а не готовый ролик.';
    const action = reason === 'too-large'
      ? 'Сохраните ролик средствами сайта, если он это позволяет.'
      : 'Импорт YouTube в этой сборке выключен. Откройте редактор и выберите свой файл.';
    await updateDownload(tabId, task.id, (current) => {
      current.state = reason === 'mse' || reason === 'empty' ? 'unsupported' : 'failed';
      current.error = error;
      current.action = action;
      current.updatedAt = Date.now();
    });
    return (await load(tabId)).downloads.find((item) => item.id === task.id) ?? task;
  }
  const bytes = read.bytes instanceof Uint8Array ? read.bytes : null;
  if (!bytes || bytes.byteLength === 0) {
    await updateDownload(tabId, task.id, (current) => {
      current.state = 'failed';
      current.error = 'Браузер не передал байты файла из страницы.';
      current.action = 'Оставьте вкладку открытой и нажмите «Повторить».';
      current.updatedAt = Date.now();
    });
    return (await load(tabId)).downloads.find((item) => item.id === task.id) ?? task;
  }
  const sniffed = sniffMedia(bytes, read.type || candidate.mimeType);
  const mime = sniffed.mime || read.type || candidate.mimeType;
  const mediaMime = Boolean(mime && /^(video|audio)\//i.test(mime));
  if (!sniffed.ok && !mediaMime) {
    await updateDownload(tabId, task.id, (current) => {
      current.state = 'failed';
      current.error = 'В blob нет распознаваемого видео или звука.';
      current.action = sniffed.reason;
      current.updatedAt = Date.now();
    });
    return (await load(tabId)).downloads.find((item) => item.id === task.id) ?? task;
  }
  const filename = filenameFor(candidate.title || 'video', undefined, mime);
  await updateDownload(tabId, task.id, (current) => {
    current.filename = filename;
    current.totalBytes = bytes.byteLength;
    current.expectedBytes = bytes.byteLength;
    current.updatedAt = Date.now();
  });
  try {
    await saveBlob(tabId, task.id, bytes, filename, mime);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await updateDownload(tabId, task.id, (current) => {
      current.state = 'failed';
      current.error = message;
      current.action = 'Нажмите «Повторить». Вкладка со страницей должна оставаться открытой.';
      current.updatedAt = Date.now();
    });
  }
  return (await load(tabId)).downloads.find((item) => item.id === task.id) ?? task;
}

async function executeInPage(tabId: number, url: string): Promise<Array<PageBlob | undefined>> {
  const read = (results: Array<{ result?: unknown }>): Array<PageBlob | undefined> =>
    results.map((item) => isPageBlob(item.result) ? item.result : undefined);
  try {
    return read(await browser.scripting.executeScript({
      target: { tabId, allFrames: true },
      world: 'MAIN',
      func: readPageBlob,
      args: [url],
    }));
  } catch {
    return read(await browser.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: readPageBlob,
      args: [url],
    }));
  }
}

function isPageBlob(value: unknown): value is PageBlob {
  if (!value || typeof value !== 'object' || !('ok' in value)) return false;
  const record = value as { ok?: unknown; reason?: unknown; bytes?: unknown };
  if (record.ok === true) return record.bytes instanceof Uint8Array;
  return record.ok === false && typeof record.reason === 'string';
}

async function downloadHls(tabId: number, candidateId: string, variantUrl?: string): Promise<DownloadTask> {
  const session = await load(tabId);
  const candidate = findCandidate(session, candidateId);
  const failed = (error: string, action: string, state: DownloadTask['state'] = 'failed'): DownloadTask => ({
    id: newTaskId(),
    candidateId,
    state,
    error,
    action,
    updatedAt: Date.now(),
  });
  if (!candidate?.url || candidate.sourceType !== 'hls') {
    return rememberTask(tabId, failed('Это не HLS-плейлист.', 'Повторите сканирование и соберите карточку HLS.'));
  }
  if (candidate.drm === 'confirmed' || candidate.drm === 'suspected') {
    return rememberTask(tabId, failed('Поток помечен как DRM или AES-128. Сборка не запускается.', 'Расширение не запрашивает ключи и не расшифровывает сегменты.', 'unsupported'));
  }
  const allowedVariant = variantUrl && candidate.variants?.some((variant) => variant.url === variantUrl) ? variantUrl : undefined;
  if (candidate.validation === 'expired' || candidate.validation === 'forbidden' || candidate.validation === 'not-found') {
    return rememberTask(tabId, failed('Ссылка на плейлист уже недействительна.', 'Запустите воспроизведение ещё раз и соберите новый адрес.'));
  }
  if (candidate.live) {
    if (candidate.downloadability !== 'record-only') {
      return rememberTask(tabId, failed('Этот эфир нельзя записать.', 'Запись есть только у HLS без DRM. DASH-эфир в этой версии не пишется.', 'unsupported'));
    }
    const task = failed('', '');
    task.state = 'assembling';
    task.recording = true;
    task.error = undefined;
    task.action = 'Идёт запись с текущего момента. Начало эфира, которого уже нет в окне, в файл не входит.';
    task.filename = filenameForAssembled(candidate.title, candidate.url, 'ts');
    await rememberTask(tabId, task);
    const stored = await startHlsCapture({
      tabId,
      task,
      candidate,
      variantUrl: allowedVariant,
    });
    await updateDownload(tabId, task.id, (currentTask) => {
      currentTask.tapeId = stored.id;
      currentTask.recording = true;
    });
    return (await load(tabId)).downloads.find((item) => item.id === task.id) ?? task;
  }
  if (candidate.downloadability !== 'assemble') {
    return rememberTask(tabId, failed('Этот плейлист нельзя собрать в один файл.', 'DASH в этой версии не собирается.', 'unsupported'));
  }
  const task = failed('', '');
  task.state = 'assembling';
  task.error = undefined;
  task.action = undefined;
  task.filename = filenameForAssembled(candidate.title, candidate.url, 'ts');
  await rememberTask(tabId, task);
  const settings = await readDownloadSettings();
  // Сборка длинная: отвечаем сразу, прогресс и результат идут сообщениями.
  void runHlsAssembly(tabId, task.id, candidate, allowedVariant, task.filename, settings);
  return (await load(tabId)).downloads.find((item) => item.id === task.id) ?? task;
}

async function runHlsAssembly(
  tabId: number,
  taskId: string,
  candidate: Candidate,
  variantUrl: string | undefined,
  filename: string | undefined,
  settings: DownloadSettings,
): Promise<void> {
  const abort = new AbortController();
  assembleStops.set(taskId, abort);
  try {
    const saved = await assembleAndSave({
      tabId,
      taskId,
      url: candidate.url || '',
      variantUrl,
      filename,
      referrer: candidate.pageUrl,
      segmentConcurrency: settings.connectionsPerFile,
      signal: abort.signal,
    });
    if (!saved.ok) {
      const explained = saved.code === 'network'
        ? await explainNetworkFailure(tabId, candidate.url, new WholeFileError(saved.error || '', saved.action || '', 'network'))
        : undefined;
      await updateDownload(tabId, taskId, (currentTask) => {
        if (currentTask.state === 'cancelled') return;
        currentTask.state = 'failed';
        currentTask.error = (explained instanceof Error && explained.message) || saved.error || 'Сборка сегментов не завершилась.';
        currentTask.action = (explained instanceof WholeFileError && explained.action) || saved.action || 'Нажмите «Повторить сборку».';
        currentTask.updatedAt = Date.now();
      });
    }
  } catch (error) {
    const explained = abort.signal.aborted ? error : await explainNetworkFailure(tabId, candidate.url, error);
    const message = explained instanceof Error ? explained.message : String(explained);
    const action = explained instanceof WholeFileError ? explained.action : 'Нажмите «Повторить сборку».';
    await updateDownload(tabId, taskId, (currentTask) => {
      if (currentTask.state === 'cancelled') return;
      currentTask.state = abort.signal.aborted ? 'cancelled' : 'failed';
      currentTask.error = message;
      currentTask.action = action;
      currentTask.updatedAt = Date.now();
    });
  } finally {
    assembleStops.delete(taskId);
  }
}

async function assembleAndSave(input: {
  tabId: number;
  taskId: string;
  url: string;
  variantUrl?: string;
  filename?: string;
  referrer?: string;
  segmentConcurrency?: number;
  signal?: AbortSignal;
}): Promise<OffscreenResult> {
  const report = (done: number, total: number): void => {
    void updateDownload(input.tabId, input.taskId, (currentTask) => {
      if (currentTask.state === 'failed' || currentTask.state === 'completed') return;
      currentTask.state = 'assembling';
      currentTask.segmentDone = done;
      currentTask.segmentTotal = total;
      currentTask.updatedAt = Date.now();
    });
  };
  if (typeof URL.createObjectURL === 'function') {
    const disk = await tryOpenDisk();
    try {
      const file = await assembleHls(input.url, {
        variantUrl: input.variantUrl,
        referrer: input.referrer,
        sink: disk?.sink,
        segmentConcurrency: input.segmentConcurrency,
        signal: input.signal,
        onProgress: (progress) => report(progress.doneSegments, progress.totalSegments),
      });
      const filename = filenameForAssembled(undefined, input.url, file.extension);
      if (disk) {
        const saved = await disk.finish();
        await deliverObjectUrl({
          tabId: input.tabId,
          taskId: input.taskId,
          objectUrl: saved.url,
          filename,
          size: saved.size,
          revoke: () => disk.release(),
        });
        return { ok: true, size: saved.size, total: saved.size };
      }
      await saveBlob(input.tabId, input.taskId, file.bytes, filename, file.mime);
      return { ok: true, size: file.size, total: file.size };
    } catch (error) {
      await disk?.abort();
      throw error;
    }
  }
  await ensureOffscreen();
  const response = await browser.runtime.sendMessage({ type: 'OFFSCREEN_ASSEMBLE', ...input });
  const result: OffscreenResult = isRecord(response) ? response as OffscreenResult : { ok: false, error: 'Страница сборки не ответила.', action: 'Нажмите «Повторить сборку».', code: 'network' };
  if (!result.ok || !result.objectUrl) return result;
  const objectUrl = result.objectUrl;
  await deliverObjectUrl({
    tabId: input.tabId,
    taskId: input.taskId,
    objectUrl,
    filename: result.filename || input.filename,
    size: result.size ?? 0,
    revoke: async () => {
      await browser.runtime.sendMessage({ type: 'OFFSCREEN_REVOKE', url: objectUrl }).catch(() => undefined);
    },
  });
  return result;
}

const tapeStartedAt = new Map<string, number>();

/**
 * Живая HLS-запись: заводим запись (tape) в session storage и запускаем цикл
 * догрузки. Остановка идёт через `stopTabRecord`/`STOP_HLS`.
 */
async function startHlsCapture(input: {
  tabId: number;
  task: DownloadTask;
  candidate: Candidate;
  variantUrl?: string;
}): Promise<TapeState> {
  const tape = createTape({
    id: newTapeId('rec'),
    mode: 'hls',
    tabId: input.tabId,
    tabTitle: input.candidate.title || (await tabTitleOf(input.tabId)),
    pageUrl: input.candidate.pageUrl || input.candidate.url,
  });
  const stored: TapeState = {
    ...tape,
    phase: 'recording',
    startedAt: Date.now(),
    filename: input.task.filename,
    segments: 0,
    taskId: input.task.id,
    notice: 'Сохранено с момента записи, не с начала эфира.',
  };
  await upsertTape(stored);
  await refreshIndicator();
  await startRecording({
    tabId: input.tabId,
    taskId: input.task.id,
    url: input.candidate.url || '',
    variantUrl: input.variantUrl,
    filename: input.task.filename,
    referrer: input.candidate.pageUrl,
    tape: {
      id: stored.id,
      pause: hlsPauseFlag(stored.id),
      activeMs: () => hlsActiveMs(stored.id, stored.startedAt),
    },
  });
  return stored;
}

/** Название вкладки для индикатора записи: без него запись выглядит безымянной. */
async function tabTitleOf(tabId: number): Promise<string> {
  try {
    const tab = await browser.tabs.get(tabId);
    return tab.title || '';
  } catch {
    return '';
  }
}

async function startRecording(input: {
  tabId: number;
  taskId: string;
  url: string;
  variantUrl?: string;
  filename?: string;
  referrer?: string;
  tape?: { id: string; pause: { value: boolean }; activeMs: () => number };
}): Promise<void> {
  if (input.tape) tapeStartedAt.set(input.tape.id, Date.now());
  if (typeof URL.createObjectURL === 'function') {
    const controller = new AbortController();
    localStops.set(input.taskId, controller);
    if (input.tape) registerHlsStop(input.tape.id, controller, tapeStartedAt.get(input.tape.id) ?? Date.now());
    holdEventPage();
    void recordLocally(input, controller.signal).finally(() => {
      localStops.delete(input.taskId);
      if (input.tape) releaseHlsStop(input.tape.id);
      releaseEventPage();
    });
    return;
  }
  await ensureOffscreen();
  const response = await browser.runtime.sendMessage({ type: 'OFFSCREEN_RECORD', tapeId: input.tape?.id, ...input });
  if (!isRecord(response) || response.ok !== true) {
    await updateDownload(input.tabId, input.taskId, (currentTask) => {
      currentTask.state = 'failed';
      currentTask.error = 'Страница записи не запустилась.';
      currentTask.action = 'Нажмите «Повторить запись».';
      currentTask.updatedAt = Date.now();
    });
  }
}

async function recordLocally(input: {
  tabId: number;
  taskId: string;
  url: string;
  variantUrl?: string;
  filename?: string;
  referrer?: string;
  tape?: { id: string; pause: { value: boolean }; activeMs: () => number };
}, signal: AbortSignal): Promise<void> {
  const disk = await tryOpenDisk();
  const tape = input.tape;
  // Обновляя activeMs, обязательно сдвигаем startedAt: иначе `activeMsOf`
  // прибавит прошедшее время второй раз и таймер «убежит» вперёд.
  const flushTape = async (patch: Partial<TapeState>): Promise<void> => {
    if (!tape) return;
    await patchTape(tape.id, { ...patch, activeMs: tape.activeMs(), startedAt: Date.now() }).then(() => refreshIndicator()).catch(() => undefined);
  };
  try {
    const file = await assembleHls(input.url, {
      variantUrl: input.variantUrl,
      referrer: input.referrer,
      sink: disk?.sink,
      record: {
        signal,
        paused: tape ? () => tape.pause.value : undefined,
        maxSeconds: maxSecondsFor('hls'),
        maxBytes: maxBytesFor('hls'),
        onTick: (tick) => {
          void flushTape({ bytes: tick.bytes, segments: tick.segments });
        },
      },
      onProgress: (progress) => {
        const now = Date.now();
        const finished = progress.totalSegments > 0 && progress.doneSegments === progress.totalSegments;
        if (!finished && now - (progressMarks.get(input.taskId) ?? 0) < 400) return;
        progressMarks.set(input.taskId, now);
        void updateDownload(input.tabId, input.taskId, (currentTask) => {
          if (currentTask.state === 'failed' || currentTask.state === 'completed') return;
          currentTask.state = 'assembling';
          currentTask.segmentDone = progress.doneSegments;
          if (progress.totalSegments > 0) currentTask.segmentTotal = progress.totalSegments;
          currentTask.bytesReceived = progress.receivedBytes;
          currentTask.recordActiveMs = tape?.activeMs();
          currentTask.updatedAt = now;
        });
      },
    });
    const filename = filenameForAssembled(undefined, input.url, file.extension);
    await flushTape({ phase: 'finalizing', bytes: file.size, segments: file.segmentCount, filename, notice: file.notice, limit: file.limit });
    if (disk) {
      const saved = await disk.finish();
      await deliverObjectUrl({
        tabId: input.tabId,
        taskId: input.taskId,
        objectUrl: saved.url,
        filename,
        size: saved.size,
        notice: file.notice,
        revoke: () => disk.release(),
      });
      await flushTape({ phase: 'saved', bytes: saved.size, filename, notice: file.notice, limit: file.limit });
      return;
    }
    await saveBlob(input.tabId, input.taskId, file.bytes, filename, file.mime);
    if (file.notice) {
      await updateDownload(input.tabId, input.taskId, (currentTask) => {
        if (currentTask.state === 'completed') currentTask.action = file.notice;
      });
    }
    await flushTape({ phase: 'saved', bytes: file.size, filename, notice: file.notice, limit: file.limit });
  } catch (error) {
    await disk?.abort();
    const message = error instanceof Error ? error.message : String(error);
    const action = error instanceof WholeFileError ? error.action : 'Нажмите «Повторить запись».';
    await flushTape({ phase: 'failed', error: recordingFailureForError(error, message, action) });
    await updateDownload(input.tabId, input.taskId, (currentTask) => {
      if (currentTask.state === 'completed') return;
      currentTask.state = 'failed';
      currentTask.error = message;
      currentTask.action = action;
      currentTask.updatedAt = Date.now();
    });
  }
}

function recordingFailureForError(error: unknown, message: string, action: string): RecordingFailure {
  if (!(error instanceof WholeFileError)) return recordingFailure('internal', message, action);
  if (error.code === 'too-large') return recordingFailure('too-large', message, action);
  if (error.code === 'network') return recordingFailure('network', message, action);
  if (error.code === 'incomplete') return recordingFailure('no-media', message, action);
  if (error.code === 'http' && /401|403|отклонил|авторизац/i.test(`${error.message} ${error.action}`)) {
    return recordingFailure('auth', message, action);
  }
  return recordingFailure('internal', message, action);
}

async function deliverObjectUrl(input: {
  tabId: number;
  taskId: string;
  objectUrl: string;
  filename?: string;
  size: number;
  notice?: string;
  revoke: () => Promise<void>;
}): Promise<void> {
  try {
    const downloadId = await downloadObjectUrl(input.objectUrl, input.filename);
    const [item] = await browser.downloads.search({ id: downloadId });
    await updateDownload(input.tabId, input.taskId, (currentTask) => {
      currentTask.browserDownloadId = downloadId;
      currentTask.expectedBytes = input.size;
      currentTask.bytesReceived = input.size;
      currentTask.totalBytes = input.size;
      if (input.filename) currentTask.filename = input.filename;
      if (item) applyDownloadSnapshot(currentTask, item);
      else currentTask.state = 'completed';
      if (input.notice && currentTask.state === 'completed') currentTask.action = input.notice;
      currentTask.updatedAt = Date.now();
    });
  } finally {
    await input.revoke();
  }
}

async function tryOpenDisk(): Promise<Awaited<ReturnType<typeof openDiskStream>> | null> {
  try {
    if (!canStreamToDisk()) return null;
    return await openDiskStream();
  } catch {
    return null;
  }
}

function holdEventPage(): void {
  eventHolders += 1;
  if (eventPulse != null) return;
  eventPulse = setInterval(() => undefined, 1000);
}

function releaseEventPage(): void {
  eventHolders = Math.max(0, eventHolders - 1);
  if (eventHolders === 0 && eventPulse != null) {
    clearInterval(eventPulse);
    eventPulse = undefined;
  }
}

async function downloadObjectUrl(url: string, filename?: string): Promise<number> {
  const downloadId = await browser.downloads.download({
    url,
    filename,
    conflictAction: 'uniquify',
    saveAs: false,
  });
  await waitForDownload(downloadId);
  return downloadId;
}

function reportDownloadProgress(tabId: number, taskId: string, received: number, total?: number): void {
  const now = Date.now();
  if (received !== total && now - (progressMarks.get(taskId) ?? 0) < 400) return;
  progressMarks.set(taskId, now);
  void updateDownload(tabId, taskId, (currentTask) => {
    if (currentTask.state === 'failed' || currentTask.state === 'completed') return;
    currentTask.state = 'downloading';
    currentTask.bytesReceived = received;
    if (total && total > 0) {
      currentTask.totalBytes = total;
      currentTask.expectedBytes = total;
    }
    currentTask.updatedAt = now;
  });
}

const progressMarks = new Map<string, number>();

type OffscreenResult = {
  ok?: boolean;
  error?: string;
  action?: string;
  code?: string;
  downloadId?: number;
  objectUrl?: string;
  filename?: string;
  size?: number;
  total?: number;
  /** `false` — сервер отдал файл целиком одним соединением. */
  ranged?: boolean;
  /** Замечание к целому файлу: не ошибка, а причина другого пути. */
  warning?: string;
};

async function saveThroughOffscreen(input: {
  tabId: number;
  taskId: string;
  url: string;
  filename?: string;
  mime?: string;
  expectedBytes?: number;
  referrer?: string;
  connections?: number;
  filesAtOnce?: number;
}): Promise<OffscreenResult> {
  await ensureOffscreen();
  const response = await browser.runtime.sendMessage({ type: 'OFFSCREEN_SAVE', ...input });
  return isRecord(response) ? response as OffscreenResult : { ok: false, error: 'Страница сохранения не ответила.', action: 'Нажмите «Повторить».', code: 'network' };
}

async function ensureOffscreen(): Promise<void> {
  const offscreen = (globalThis as { chrome?: { offscreen?: {
    createDocument: (options: { url: string; reasons: string[]; justification: string }) => Promise<void>;
    hasDocument: () => Promise<boolean>;
  } } }).chrome?.offscreen;
  if (!offscreen) throw new WholeFileError('В этом браузере нет способа записать собранный файл.', 'Обновите Chrome или повторите загрузку.', 'network');
  if (!(await offscreen.hasDocument())) {
    await offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['BLOBS'],
      justification: 'Сохраняем целый видеофайл на диск, минуя фрагмент из кэша плеера.',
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
  throw new WholeFileError('Страница сохранения не ответила.', 'Нажмите «Повторить».', 'network');
}

/** Отмена в offscreen-документе только если он уже открыт. */
async function cancelInOffscreen(taskId: string): Promise<void> {
  const offscreen = (globalThis as { chrome?: { offscreen?: { hasDocument: () => Promise<boolean> } } }).chrome?.offscreen;
  if (!offscreen) return;
  try {
    if (!(await offscreen.hasDocument())) return;
  } catch {
    return;
  }
  await browser.runtime.sendMessage({ type: 'OFFSCREEN_CANCEL', taskId }).catch(() => undefined);
}

async function updateDownload(tabId: number, taskId: string, fn: (task: DownloadTask) => void): Promise<void> {
  try {
    const stored = await browser.storage.session.get(storageKey(tabId));
    if (!cache.has(tabId) && stored[storageKey(tabId)] == null) return;
  } catch {
    if (!cache.has(tabId)) return;
  }
  await mutate(tabId, (session) => {
    const currentTask = session.downloads.find((item) => item.id === taskId);
    if (!currentTask) return;
    fn(currentTask);
  });
}

async function saveBlob(tabId: number, taskId: string, bytes: Uint8Array, filename: string | undefined, mime?: string): Promise<void> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: mime || 'application/octet-stream' });
  const objectUrl = URL.createObjectURL(blob);
  try {
    const downloadId = await browser.downloads.download({
      url: objectUrl,
      filename,
      conflictAction: 'uniquify',
      saveAs: false,
    });
    await updateDownload(tabId, taskId, (currentTask) => {
      currentTask.browserDownloadId = downloadId;
      currentTask.state = 'verifying';
      currentTask.bytesReceived = bytes.byteLength;
      currentTask.totalBytes = bytes.byteLength;
      currentTask.expectedBytes = bytes.byteLength;
      currentTask.error = undefined;
      currentTask.updatedAt = Date.now();
    });
    const item = await waitForDownload(downloadId);
    await updateDownload(tabId, taskId, (currentTask) => {
      applyDownloadSnapshot(currentTask, item);
      currentTask.updatedAt = Date.now();
    });
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function waitForDownload(id: number): Promise<browser.Downloads.DownloadItem> {
  const started = Date.now();
  while (Date.now() - started < 5 * 60 * 1000) {
    const [item] = await browser.downloads.search({ id });
    if (item && (item.state === 'complete' || item.state === 'interrupted')) return item;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new WholeFileError(
    'Браузер не подтвердил сохранение файла за 5 минут.',
    'Откройте загрузки браузера и проверьте, не остановился ли файл. Затем нажмите «Повторить».',
    'network',
  );
}

async function rememberTask(tabId: number, task: DownloadTask): Promise<DownloadTask> {
  await mutate(tabId, (session) => {
    const index = session.downloads.findIndex((item) => item.id === task.id);
    if (index >= 0) session.downloads[index] = task;
    else session.downloads.unshift(task);
    session.downloads = session.downloads.slice(0, 20);
  });
  return task;
}

async function resolveTabId(windowId?: number): Promise<number | null> {
  if (windowId != null) {
    const [active] = await browser.tabs.query({ active: true, windowId });
    // Окно расширения: попап или страница настроек сама стала активной вкладкой.
    // Тогда нужен последний веб-сайт этого окна, а не пустой ответ.
    if (active?.id != null && isWebPageUrl(active.url)) return active.id;
    return lastWebTabIn(windowId);
  }
  const [active] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
  if (active?.id != null && isWebPageUrl(active.url)) return active.id;
  if (lastTargetTabId != null && (await tabExists(lastTargetTabId))) return lastTargetTabId;
  try {
    const stored = await browser.storage.session.get('lastTargetTabId');
    const storedId = stored.lastTargetTabId;
    if (typeof storedId === 'number' && (await tabExists(storedId))) return storedId;
  } catch {
    /* session storage может быть недоступен. */
  }
  const tabs = await browser.tabs.query({});
  const web = tabs.filter((tab) => tab.id != null && isWebPageUrl(tab.url));
  web.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
  return web[0]?.id ?? null;
}

/** Последняя по времени открытая веб-вкладка окна. */
async function lastWebTabIn(windowId: number): Promise<number | null> {
  const tabs = await browser.tabs.query({ windowId });
  const web = tabs.filter((tab) => tab.id != null && isWebPageUrl(tab.url));
  if (web.length === 0) return null;
  if (lastTargetTabId != null && web.some((tab) => tab.id === lastTargetTabId)) return lastTargetTabId;
  web.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
  return web[0]?.id ?? null;
}

async function tabExists(tabId: number): Promise<boolean> {
  try {
    const tab = await browser.tabs.get(tabId);
    return isWebPageUrl(tab.url);
  } catch {
    return false;
  }
}

async function tabSummary(tabId: number): Promise<{ id: number; url?: string; title?: string }> {
  try {
    const tab = await browser.tabs.get(tabId);
    return { id: tabId, url: tab.url, title: tab.title };
  } catch {
    return { id: tabId };
  }
}

async function inject(tabId: number): Promise<string | undefined> {
  try {
    await browser.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['content-isolated.js'],
    });
  } catch (error) {
    return `Не удалось внедрить сканер: ${error instanceof Error ? error.message : String(error)}. Разрешите доступ к сайту и повторите.`;
  }
  try {
    await browser.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['content-main.js'],
      world: 'MAIN',
    });
  } catch (error) {
    console.warn('MAIN world не внедрился', error);
  }
  return undefined;
}

async function syncContentScripts(): Promise<void> {
  try {
    const perms = await browser.permissions.getAll();
    for (const origin of perms.origins ?? []) await registerOrigin(origin);
  } catch (error) {
    console.warn('Не удалось восстановить content scripts', error);
  }
}

async function registerOrigin(pattern: string): Promise<void> {
  if (!pattern.includes('://') && pattern !== '<all_urls>') return;
  const ids = scriptIds(pattern);
  let existing = new Set<string>();
  try {
    existing = new Set((await browser.scripting.getRegisteredContentScripts()).map((script) => script.id));
  } catch (error) {
    console.warn('Список content scripts недоступен', error);
    return;
  }
  if (!existing.has(ids.iso)) {
    await browser.scripting.registerContentScripts([
      {
        id: ids.iso,
        js: ['content-isolated.js'],
        matches: [pattern],
        runAt: 'document_start',
        allFrames: true,
        persistAcrossSessions: true,
      },
    ]);
  }
  if (!existing.has(ids.main)) {
    try {
      await browser.scripting.registerContentScripts([
        {
          id: ids.main,
          js: ['content-main.js'],
          matches: [pattern],
          runAt: 'document_start',
          allFrames: true,
          world: 'MAIN',
          persistAcrossSessions: true,
        },
      ]);
    } catch (error) {
      console.warn('Регистрация MAIN world пропущена', error);
    }
  }
}

async function unregisterOrigin(pattern: string): Promise<void> {
  const ids = scriptIds(pattern);
  try {
    await browser.scripting.unregisterContentScripts({ ids: [ids.iso, ids.main] });
  } catch {
    /* Скрипт мог не быть зарегистрирован. */
  }
}

function scriptIds(pattern: string): { iso: string; main: string } {
  let hash = 5381;
  for (const char of pattern) hash = ((hash * 33) ^ char.charCodeAt(0)) >>> 0;
  const base = `uvd-${hash.toString(16)}`;
  return { iso: `${base}-iso`, main: `${base}-main` };
}

let progressTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleProgressPoll(): void {
  if (progressTimer != null) return;
  progressTimer = setTimeout(() => {
    progressTimer = undefined;
    void pollDownloadProgress();
  }, 400);
}

async function pollDownloadProgress(): Promise<void> {
  await serial(async () => {
    await ensureCache();
    let active = false;
    for (const session of cache.values()) {
      let changed = false;
      for (const task of session.downloads) {
        if (task.browserDownloadId == null || task.state === 'completed' || task.state === 'failed' || task.state === 'unsupported' || task.state === 'cancelled') continue;
        const [item] = await browser.downloads.search({ id: task.browserDownloadId });
        if (!item) {
          if (Date.now() - task.updatedAt > 8000) {
            task.state = 'failed';
            task.error = 'Загрузка пропала из списка браузера до завершения.';
            task.action = 'Нажмите «Повторить». Если файл уже лежит в загрузках, откройте его оттуда.';
            task.updatedAt = Date.now();
            changed = true;
          } else {
            active = true;
          }
          continue;
        }
        const next = applyDownloadSnapshot(task, item);
        if (next === 'failed' && task.expectedBytes && task.bytesReceived && isShortFile(task.bytesReceived, task.expectedBytes) && task.browserDownloadId != null) {
          void browser.downloads.removeFile(task.browserDownloadId).catch(() => undefined);
        }
        if (next === 'completed') {
          const candidate = findCandidate(session, task.candidateId);
          if (candidate) candidate.validation = 'valid';
        }
        if (next) {
          task.updatedAt = Date.now();
          changed = true;
        }
        if (next !== 'completed' && next !== 'failed') active = true;
      }
      if (changed) {
        finalizeSession(session);
        await save(session);
      }
    }
    if (active) scheduleProgressPoll();
  });
}

function applyDownloadSnapshot(task: DownloadTask, item: browser.Downloads.DownloadItem): DownloadTask['state'] | undefined {
  const previous = `${task.state}|${task.bytesReceived ?? ''}|${task.totalBytes ?? ''}|${task.savedPath ?? ''}`;
  const received = item.bytesReceived > 0 ? item.bytesReceived : task.bytesReceived;
  const total = item.totalBytes > 0 ? item.totalBytes : undefined;
  if (received != null) task.bytesReceived = received;
  if (task.expectedBytes && task.expectedBytes > 0) task.totalBytes = task.expectedBytes;
  else if (total != null) task.totalBytes = total;
  if (item.filename) {
    task.savedPath = item.filename;
    task.filename = item.filename.split(/[\\/]/).pop();
  }
  if (item.state === 'complete') {
    const size = item.fileSize > 0 ? item.fileSize : item.bytesReceived;
    const expected = task.expectedBytes;
    if (item.exists === false || !size) {
      task.state = 'failed';
      task.error = 'Браузер завершил загрузку, но файл пустой или отсутствует.';
      task.action = 'Повторите скачивание. Если сервер отдал страницу вместо видео, ссылка уже недействительна.';
    } else if (expected && isShortFile(size, expected)) {
      task.state = 'failed';
      task.bytesReceived = size;
      task.totalBytes = expected;
      task.error = `Сохранено ${formatBytes(size) ?? `${size} Б`} из ${formatBytes(expected)}. Это не весь ролик: в файл попал фрагмент, а не целое видео.`;
      task.action = 'Нажмите «Повторить». Новый запрос идёт мимо кэша плеера и не останавливается вместе с вкладкой.';
    } else {
      task.state = 'completed';
      task.bytesReceived = size;
      if (!task.totalBytes || task.totalBytes < size) task.totalBytes = size;
    }
  } else if (item.state === 'interrupted') {
    const mapped = interruptMessage(item.error);
    task.state = 'failed';
    task.error = mapped.error;
    task.action = mapped.action;
  } else if (item.paused) {
    task.state = 'paused';
  } else if (item.state === 'in_progress') {
    task.state = 'downloading';
  }
  const next = `${task.state}|${task.bytesReceived ?? ''}|${task.totalBytes ?? ''}|${task.savedPath ?? ''}`;
  return previous === next ? undefined : task.state;
}

function interruptMessage(code?: string): { error: string; action: string } {
  switch (code) {
    case 'USER_CANCELED':
      return { error: 'Скачивание отменено.', action: 'Нажмите «Скачать» ещё раз, если файл нужен.' };
    case 'FILE_FAILED':
    case 'FILE_ACCESS_DENIED':
    case 'FILE_NO_SPACE':
    case 'FILE_TOO_LARGE':
      return {
        error: `Браузер не смог записать файл (${code}).`,
        action: 'Освободите место и проверьте права на папку загрузок.',
      };
    case 'NETWORK_FAILED':
    case 'NETWORK_TIMEOUT':
    case 'NETWORK_DISCONNECTED':
      return {
        error: `Сеть прервала скачивание (${code}).`,
        action: 'Проверьте соединение и повторите. Продолжение с места обрыва зависит от Range и ETag сервера.',
      };
    default:
      return {
        error: `Скачивание прервано${code ? `: ${code}` : ''}.`,
        action: 'Повторите попытку. Если сервер требует свежую подпись, обновите страницу и запустите воспроизведение.',
      };
  }
}

function sanitizeObservation(value: unknown): RawObservation | null {
  if (!isRecord(value) || typeof value.url !== 'string' || value.url.length > 4000) return null;
  const origin = allowedOrigin(value.origin);
  if (!origin) return null;
  const observation: RawObservation = {
    url: value.url,
    origin,
    via: typeof value.via === 'string' ? value.via.slice(0, 40) : origin,
  };
  if (typeof value.mimeType === 'string') observation.mimeType = value.mimeType.slice(0, 120);
  if (typeof value.httpStatus === 'number' && value.httpStatus >= 100 && value.httpStatus < 600) observation.httpStatus = value.httpStatus;
  if (typeof value.durationSec === 'number' && value.durationSec > 0 && value.durationSec < 60 * 60 * 24) observation.durationSec = value.durationSec;
  if (value.drm === 'none' || value.drm === 'suspected' || value.drm === 'confirmed' || value.drm === 'unknown') observation.drm = value.drm;
  if (value.live === true) observation.live = true;
  const extra = Array.isArray(value.extraOrigins) ? value.extraOrigins.map(allowedOrigin).filter((item): item is DetectionOrigin => item != null) : [];
  if (extra.length > 0) observation.extraOrigins = extra.slice(0, 4);
  const variants = sanitizeVariants(value.variants);
  if (variants.length > 0) observation.variants = variants;
  const audio = sanitizeAudio(value.audioTracks);
  if (audio.length > 0) observation.audioTracks = audio;
  const subtitles = sanitizeSubtitles(value.subtitleTracks);
  if (subtitles.length > 0) observation.subtitleTracks = subtitles;
  return observation;
}

function sanitizeVariants(value: unknown): Variant[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 20).flatMap((item) => {
    if (!isRecord(item) || typeof item.url !== 'string' || item.url.length > 4000) return [];
    const variant: Variant = { id: typeof item.id === 'string' ? item.id.slice(0, 40) : 'variant', url: item.url };
    if (typeof item.width === 'number') variant.width = item.width;
    if (typeof item.height === 'number') variant.height = item.height;
    if (typeof item.bandwidth === 'number') variant.bandwidth = item.bandwidth;
    if (typeof item.codecs === 'string') variant.codecs = item.codecs.slice(0, 120);
    if (typeof item.label === 'string') variant.label = item.label.slice(0, 40);
    if (typeof item.audioGroup === 'string') variant.audioGroup = item.audioGroup.slice(0, 40);
    if (typeof item.subtitleGroup === 'string') variant.subtitleGroup = item.subtitleGroup.slice(0, 40);
    return [variant];
  });
}

function sanitizeAudio(value: unknown): AudioTrack[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 10).flatMap((item) => {
    if (!isRecord(item)) return [];
    const track: AudioTrack = {};
    if (typeof item.url === 'string') track.url = item.url.slice(0, 4000);
    if (typeof item.language === 'string') track.language = item.language.slice(0, 20);
    if (typeof item.label === 'string') track.label = item.label.slice(0, 80);
    if (typeof item.channels === 'string') track.channels = item.channels.slice(0, 20);
    return track.url || track.label ? [track] : [];
  });
}

function sanitizeSubtitles(value: unknown): SubtitleTrack[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 10).flatMap((item) => {
    if (!isRecord(item) || typeof item.url !== 'string') return [];
    return [{
      url: item.url.slice(0, 4000),
      language: typeof item.language === 'string' ? item.language.slice(0, 20) : undefined,
      label: typeof item.label === 'string' ? item.label.slice(0, 80) : undefined,
      format: typeof item.format === 'string' ? item.format.slice(0, 20) : undefined,
    }];
  });
}

function allowedOrigin(value: unknown): DetectionOrigin | null {
  const origins: DetectionOrigin[] = ['dom', 'metadata', 'player-config', 'inline-state', 'webrequest', 'resource-timing', 'fetch-hook', 'xhr-hook', 'iframe', 'site-adapter', 'manual'];
  return typeof value === 'string' && origins.includes(value as DetectionOrigin) ? value as DetectionOrigin : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isScanBatch(value: unknown): value is ScanBatch {
  if (!isRecord(value) || !Array.isArray(value.observations) || !Array.isArray(value.inaccessibleFrames)) return false;
  return typeof value.frameUrl === 'string' && typeof value.pageUrl === 'string';
}

function newTaskId(): string {
  return `dl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function newTapeId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
