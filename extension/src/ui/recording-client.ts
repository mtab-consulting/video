import browser from 'webextension-polyfill';
import { startCapture, tabCaptureApi, type CaptureHandle } from '../background/capture';
import { activeMsOf, type TapeState } from '../common/recording';

/**
 * Запись вкладки без offscreen-документа — путь Firefox.
 *
 * В Firefox нет ни `tabCapture`, ни offscreen API, поэтому `MediaRecorder`
 * работает прямо в панели расширения через `getDisplayMedia`. Панель при этом
 * должна оставаться открытой: это ограничение браузера, и о нём сказано
 * в интерфейсе прямо.
 */

export type LocalCapture = {
  tapeId: string;
  handle: CaptureHandle;
  timer: number;
};

let current: LocalCapture | undefined;

export function localCaptureFor(tapeId: string): LocalCapture | undefined {
  return current?.tapeId === tapeId ? current : undefined;
}

export async function startLocalCapture(tape: TapeState): Promise<{ ok: boolean; error?: string; action?: string }> {
  if (current) return { ok: true };
  const started = await startCapture({
    displayMedia: true,
    onProgress: (snapshot) => {
      void browser.runtime.sendMessage({
        type: 'TAB_RECORD_PROGRESS',
        tapeId: tape.id,
        bytes: snapshot.bytes,
        paused: snapshot.paused,
        mimeType: snapshot.mimeType,
      }).catch(() => undefined);
    },
    onEnded: (reason) => {
      void browser.runtime.sendMessage({ type: 'TAB_RECORD_ENDED', tapeId: tape.id, reason }).catch(() => undefined);
    },
  });
  if ('error' in started) {
    return { ok: false, error: started.error.message, action: started.error.action };
  }
  const timer = window.setInterval(() => {
    void browser.runtime.sendMessage({
      type: 'TAB_RECORD_PROGRESS',
      tapeId: tape.id,
      bytes: started.handle.snapshot().bytes,
    }).catch(() => undefined);
  }, 1000);
  current = { tapeId: tape.id, handle: started.handle, timer };
  void browser.runtime.sendMessage({ type: 'TAB_RECORD_STARTED', tapeId: tape.id }).catch(() => undefined);
  return { ok: true };
}

export function pauseLocalCapture(paused: boolean): void {
  if (!current) return;
  if (paused) current.handle.pause();
  else current.handle.resume();
}

export async function stopLocalCapture(tape: TapeState): Promise<{ ok: boolean; error?: string; action?: string }> {
  const local = current;
  if (!local) return { ok: false, error: 'Запись уже закрыта.' };
  current = undefined;
  window.clearInterval(local.timer);
  const result = await local.handle.stop();
  if (!result.ok || !result.url) {
    await local.handle.release();
    return { ok: false, error: result.error?.message, action: result.error?.action };
  }
  const base = (tape.tabTitle || 'record').replace(/[^\p{L}\p{N}._-]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'record';
  const ext = result.mimeType.includes('mp4') ? 'mp4' : 'webm';
  try {
    await browser.downloads.download({
      url: result.url,
      filename: `${base}.${ext}`,
      conflictAction: 'uniquify',
      saveAs: false,
    });
    await browser.runtime.sendMessage({
      type: 'TAB_RECORD_LOCAL_SAVED',
      tapeId: tape.id,
      bytes: result.size,
      filename: `${base}.${ext}`,
      notice: result.notice,
      activeMs: activeMsOf(tape),
    }).catch(() => undefined);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: `Браузер не начал сохранение: ${error instanceof Error ? error.message : String(error)}` };
  } finally {
    await local.handle.release();
  }
}

export function hasTabCapture(): boolean {
  return typeof tabCaptureApi()?.getMediaStreamId === 'function';
}
