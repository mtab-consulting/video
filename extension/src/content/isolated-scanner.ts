import browser from 'webextension-polyfill';
import { OBSERVER_DEBOUNCE_MS } from '../common/types';
import type { InaccessibleFrame, RawObservation, ScanBatch } from '../common/types';
import { classifyUrl } from '../discovery/url-classifier';
import { collectFromDocument } from '../discovery/dom-collect';
import { observationsFromHook } from '../discovery/hook-report';

type IsolatedState = {
  hooked: boolean;
  nonce: string;
  reportedResources: Set<string>;
  resourceSizes: Map<string, number>;
  scanning: boolean;
  scanPending: boolean;
  startedLate: boolean;
};

const host = globalThis as { __UVD_ISOLATED__?: IsolatedState };
const state: IsolatedState = (host.__UVD_ISOLATED__ ??= {
  hooked: false,
  nonce: '',
  reportedResources: new Set<string>(),
  resourceSizes: new Map<string, number>(),
  scanning: false,
  scanPending: false,
  startedLate: document.readyState !== 'loading',
});
state.resourceSizes ??= new Map<string, number>();

const hookQueue: RawObservation[] = [];
const pendingBlobs: RawObservation[] = [];
let hookTimer = 0;
window.addEventListener('message', (event) => {
  void onPageMessage(event);
});

void start();

async function start(): Promise<void> {
  await waitForDocumentElement();
  state.nonce = ensureNonce();
  const hookLate = document.readyState !== 'loading';
  if (!hookLate) {
    try {
      await browser.runtime.sendMessage({
        type: 'FULL_LOAD',
        timeOrigin: performance.timeOrigin,
        pageUrl: location.href,
      });
    } catch {
      /* Фоновый контекст мог ещё не подняться. Повторный скан всё равно уйдёт. */
    }
  }
  if (!state.hooked) {
    state.hooked = true;
    installObservers();
    browser.runtime.onMessage.addListener((message: unknown) => {
      if (!isRecord(message) || message.type !== 'SCAN_NOW') return undefined;
      return scanAndReport();
    });
  }
  await scanAndReport();
}

function installObservers(): void {
  const observer = new MutationObserver(() => scheduleScan());
  observer.observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['src', 'href', 'data-src', 'data-video', 'data-url', 'data-hls', 'content'],
  });
  document.addEventListener('loadedmetadata', () => scheduleScan(), true);
  document.addEventListener('durationchange', () => scheduleScan(), true);
  document.addEventListener('play', () => scheduleScan(), true);
  document.addEventListener('playing', () => scheduleScan(), true);
  document.addEventListener('emptied', () => scheduleScan(), true);
  try {
    const resources = new PerformanceObserver(() => scheduleScan());
    resources.observe({ type: 'resource', buffered: true });
  } catch {
    /* Resource Timing недоступен в этом документе. */
  }
}

let scanTimer = 0;
function scheduleScan(): void {
  window.clearTimeout(scanTimer);
  scanTimer = window.setTimeout(() => {
    void scanAndReport();
  }, OBSERVER_DEBOUNCE_MS);
}

async function onPageMessage(event: MessageEvent): Promise<void> {
  if (event.source !== window || event.origin !== location.origin) return;
  const data = event.data;
  if (!isRecord(data) || data.source !== 'uvd-main' || data.nonce !== state.nonce) return;
  if (data.kind === 'net') {
    queueHook(data);
    return;
  }
  if (data.kind === 'blob' && typeof data.url === 'string' && data.url.startsWith('blob:')) {
    pendingBlobs.push({
      url: data.url,
      origin: 'dom',
      via: 'blob',
      isBlob: true,
      mse: data.mse === true,
      mimeType: typeof data.mime === 'string' && data.mime ? data.mime : undefined,
      contentLength: typeof data.size === 'number' && data.size > 0 ? data.size : undefined,
    });
    scheduleScan();
    return;
  }
  if (data.kind !== 'spa') return;
  const href = typeof data.href === 'string' ? data.href : location.href;
  try {
    await browser.runtime.sendMessage({ type: 'SPA_NAVIGATION', href });
  } catch {
    /* Сообщение не должно ломать страницу. */
  }
  await scanAndReport();
}

async function scanAndReport(): Promise<{ ok: boolean }> {
  if (state.scanning) {
    state.scanPending = true;
    return { ok: false };
  }
  state.scanning = true;
  try {
    const collected = collectFromDocument(document, location.href);
    const inaccessible = await confirmBlockedFrames(collected.inaccessibleFrames);
    const observations = [...collected.observations, ...pendingBlobs.splice(0), ...resourceObservations()];
    const batch: ScanBatch = {
      pageUrl: pageUrl(),
      frameUrl: location.href,
      hookLate: state.startedLate,
      documentTitle: collected.documentTitle,
      hasEmptyMediaElement: collected.hasEmptyMediaElement,
      observations,
      inaccessibleFrames: inaccessible,
    };
    await browser.runtime.sendMessage({ type: 'SCAN_BATCH', batch });
    return { ok: true };
  } catch {
    return { ok: false };
  } finally {
    state.scanning = false;
    if (state.scanPending) {
      state.scanPending = false;
      window.clearTimeout(scanTimer);
      scanTimer = window.setTimeout(() => {
        void scanAndReport();
      }, OBSERVER_DEBOUNCE_MS);
    }
  }
}

async function confirmBlockedFrames(frames: InaccessibleFrame[]): Promise<InaccessibleFrame[]> {
  const blocked: InaccessibleFrame[] = [];
  for (const frame of frames.slice(0, 8)) {
    try {
      const response = await browser.runtime.sendMessage({ type: 'HAS_ORIGIN', origin: frame.origin });
      if (isRecord(response) && response.allowed === true) continue;
    } catch {
      /* Нет ответа — показываем недостающий доступ, а не «видео нет». */
    }
    blocked.push(frame);
  }
  return blocked;
}

function resourceObservations(): RawObservation[] {
  const found: RawObservation[] = [];
  let entries: PerformanceEntry[] = [];
  try {
    entries = performance.getEntriesByType('resource');
  } catch {
    return found;
  }
  for (const entry of entries) {
    const classified = classifyUrl(entry.name, '', { origin: 'resource-timing' });
    if (!classified.relevant) continue;
    const timing = entry as PerformanceResourceTiming;
    const status = timing.responseStatus;
    const size = status === 200 && timing.encodedBodySize > 0 ? timing.encodedBodySize : undefined;
    const known = state.reportedResources.has(entry.name);
    if (known && (size == null || state.resourceSizes.get(entry.name) === size)) continue;
    state.reportedResources.add(entry.name);
    if (size) state.resourceSizes.set(entry.name, size);
    found.push({
      url: entry.name,
      origin: 'resource-timing',
      via: 'resource-timing',
      contentLength: size,
      contentLengthExact: size != null,
    });
  }
  return found;
}

function queueHook(data: Record<string, unknown>): void {
  try {
    const observations = observationsFromHook({
      via: data.via === 'xhr' ? 'xhr' : 'fetch',
      url: typeof data.url === 'string' ? data.url : '',
      pageUrl: location.href,
      mime: typeof data.mime === 'string' ? data.mime : undefined,
      status: typeof data.status === 'number' ? data.status : undefined,
      text: typeof data.text === 'string' ? data.text : undefined,
    });
    if (observations.length === 0) return;
    hookQueue.push(...observations);
    if (hookQueue.length >= 40) {
      window.clearTimeout(hookTimer);
      void flushHook();
      return;
    }
    window.clearTimeout(hookTimer);
    hookTimer = window.setTimeout(() => void flushHook(), OBSERVER_DEBOUNCE_MS);
  } catch {
    /* Сообщение страницы не должно ломать сканер. */
  }
}

async function flushHook(): Promise<void> {
  const observations = hookQueue.splice(0, 40);
  if (observations.length === 0) return;
  try {
    await browser.runtime.sendMessage({
      type: 'HOOK_BATCH',
      observations,
      pageUrl: pageUrl(),
      frameUrl: location.href,
    });
  } catch {
    /* Фоновый контекст мог уснуть. Следующий пакет придёт после нового запроса. */
  }
  if (hookQueue.length > 0) {
    hookTimer = window.setTimeout(() => void flushHook(), OBSERVER_DEBOUNCE_MS);
  }
}

function pageUrl(): string {
  try {
    return window.top?.location.href || location.href;
  } catch {
    return location.href;
  }
}

function ensureNonce(): string {
  const existing = document.documentElement.getAttribute('data-uvd-nonce');
  if (existing) return existing;
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const nonce = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  document.documentElement.setAttribute('data-uvd-nonce', nonce);
  return nonce;
}

function waitForDocumentElement(): Promise<void> {
  if (document.documentElement) return Promise.resolve();
  return new Promise((resolve) => {
    const observer = new MutationObserver(() => {
      if (!document.documentElement) return;
      observer.disconnect();
      resolve();
    });
    observer.observe(document, { childList: true });
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
