/**
 * Настройки скорости загрузки.
 *
 * Значения проверяются на входе и на выходе: в storage могло остаться что
 * угодно (старая версия, ручная правка, повреждённая запись). Больше — не
 * значит быстрее: сервер может отдавать по одному соединению, а лишние
 * запросы только греют канал и мешают странице.
 *
 * Файл намеренно не знает про `browser`: те же правила проверяются в юнит-
 * тестах без расширения. Чтение и запись — в `background/download-settings-store.ts`.
 */
export type DownloadSettings = {
  /** Одновременных соединений на один файл. */
  connectionsPerFile: number;
  /** Сколько файлов качать одновременно. */
  filesAtOnce: number;
};

export const DOWNLOAD_LIMITS = {
  connectionsMin: 1,
  connectionsMax: 16,
  connectionsDefault: 6,
  filesMin: 1,
  filesMax: 4,
  filesDefault: 2,
} as const;

export const DEFAULT_DOWNLOAD_SETTINGS: DownloadSettings = {
  connectionsPerFile: DOWNLOAD_LIMITS.connectionsDefault,
  filesAtOnce: DOWNLOAD_LIMITS.filesDefault,
};

export const DOWNLOAD_SETTINGS_KEY = 'downloadSettings';

export function normalizeConnections(value: unknown): number {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number)) return DOWNLOAD_LIMITS.connectionsDefault;
  return Math.max(DOWNLOAD_LIMITS.connectionsMin, Math.min(DOWNLOAD_LIMITS.connectionsMax, Math.round(number)));
}

export function normalizeFilesAtOnce(value: unknown): number {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number)) return DOWNLOAD_LIMITS.filesDefault;
  return Math.max(DOWNLOAD_LIMITS.filesMin, Math.min(DOWNLOAD_LIMITS.filesMax, Math.round(number)));
}

export function normalizeDownloadSettings(value: unknown): DownloadSettings {
  const record = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  return {
    connectionsPerFile: normalizeConnections(record.connectionsPerFile),
    filesAtOnce: normalizeFilesAtOnce(record.filesAtOnce),
  };
}

/** Подсказка в интерфейсе: почему не стоит ставить максимум. */
export function downloadTuningHint(settings: DownloadSettings): string {
  if (settings.connectionsPerFile >= 12 || settings.filesAtOnce >= 4) {
    return 'Очень много соединений: часть сайтов отвечает медленнее или начинает отклонять запросы. Если скорость не растёт, уменьшите значения.';
  }
  if (settings.connectionsPerFile <= 2) {
    return 'Мало соединений: на канале с большой задержкой загрузка будет медленнее. Попробуйте 4–8.';
  }
  return 'Больше — не всегда быстрее: скорость упирается в сервер и канал. 4–8 соединений обычно дают весь доступный темп.';
}
