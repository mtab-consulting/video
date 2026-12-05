import type { ImportRequest, ImportResult, VideoImportAdapter } from './types';
import { detectSiteImport } from '../extension/src/common/site-import';
import { CompanionClient } from '../extension/src/common/companion-client';

/**
 * Импорт с YouTube и VK через локальный helper.
 *
 * Здесь нет запуска процесса: расширение и этот модуль вызывают HTTP на
 * 127.0.0.1, а yt-dlp запускает отдельный процесс `uvd-companion` (helper/).
 * Так требование «браузер не порождает процессы» выполняется буквально, а не
 * обходится.
 *
 * Юридические блокеры ниже — не декорация. Пока хотя бы один не снят,
 * `ytdlpAdapter.enabled` остаётся false и адаптер отказывает. Включение —
 * только явным переключателем в настройках (см. `docs/site-import-legal.md`).
 */
export const ytdlpLicense = {
  project: 'yt-dlp',
  license: 'Unlicense',
  ffmpeg: 'LGPL-only',
  helper: 'MIT (код этого репозитория)',
} as const;

export const ytdlpEnableBlockers = [
  'Условия YouTube запрещают скачивание иначе, чем их кнопкой, и автоматический доступ мимо публичных интерфейсов. Исключение «если разрешает закон» не проверено юристом для извлекателя в платном редакторе.',
  'Не установлено, является ли вычисление параметров sig и n техническим средством защиты по статье 1299 ГК РФ и по нормам стран продажи. Письмо EFF от 17 ноября 2020 описывает позицию по 17 USC § 1201, это не решение суда.',
  'Не проверено, пропустят ли Chrome Web Store и Firefox AMO продукт, в котором извлекатель YouTube можно включить.',
  'Перед любой склейкой дорожек нужна сверка, что ffmpeg собран как LGPL и не связан с GPL-библиотеками.',
  'Чужие cookie, сессия, PO token, лицензия Widevine, EME и адрес EXT-X-KEY в этот адаптер не входят даже после проверки.',
] as const;

/** Состояние, которое видит остальная система. `canHandle` не врёт: без opt-in — отказ. */
export type YtdlpAdapterState = {
  enabled: boolean;
  companionUrl: string;
  companionToken?: string;
  fetchImpl?: typeof fetch;
};

let state: YtdlpAdapterState = { enabled: false, companionUrl: 'http://127.0.0.1:8791' };
const listeners = new Set<(next: YtdlpAdapterState) => void>();

export function configureYtdlpAdapter(next: Partial<YtdlpAdapterState>): YtdlpAdapterState {
  state = { ...state, ...next };
  for (const listener of listeners) listener(state);
  return state;
}

export function ytdlpAdapterState(): YtdlpAdapterState {
  return state;
}

export function onYtdlpAdapterChange(listener: (next: YtdlpAdapterState) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function client(): CompanionClient {
  return new CompanionClient({
    baseUrl: state.companionUrl,
    token: state.companionToken,
    fetchImpl: state.fetchImpl,
  });
}

export const ytdlpAdapter: VideoImportAdapter = {
  id: 'yt-dlp',
  label: 'YouTube и VK через локальный helper',
  /** В публичной сборке адаптер есть, но выключен до явного согласия. */
  shipped: true,
  canHandle(source: string): boolean {
    if (!state.enabled) return false;
    return detectSiteImport(source) != null;
  },
  async importMedia(request: ImportRequest): Promise<ImportResult> {
    const detected = detectSiteImport(request.source);
    if (!detected) {
      return { status: 'rejected', adapterId: this.id, reason: 'Адаптер принимает только ссылки YouTube и VK.' };
    }
    if (!state.enabled) {
      return { status: 'needs-opt-in', adapterId: this.id, blockers: ytdlpEnableBlockers };
    }
    const companion = client();
    const health = await companion.health();
    if (!health.ok) {
      return { status: 'helper-error', adapterId: this.id, error: health.error };
    }
    if (!health.value.ytdlp.ok) {
      return { status: 'helper-error', adapterId: this.id, error: { code: 'ytdlp-missing', detail: health.value.ytdlp.error } };
    }
    const probed = await companion.probe(detected.site, detected.id);
    if (!probed.ok) return { status: 'helper-error', adapterId: this.id, error: probed.error };
    if (probed.value.error) return { status: 'source-error', adapterId: this.id, error: probed.value.error };
    return {
      status: 'resolved',
      adapterId: this.id,
      site: detected.site,
      id: detected.id,
      title: probed.value.title,
      durationSec: probed.value.durationSec,
      formats: probed.value.formats,
    };
  },
};
