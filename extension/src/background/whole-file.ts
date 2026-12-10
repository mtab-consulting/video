import { formatBytes } from '../common/format';
import { WholeFileError } from '../common/download-errors';
import { DEFAULT_CONNECTIONS, MAX_CONNECTIONS, downloadSegmented } from './segmented-download';

export const MAX_IN_MEMORY_BYTES = 512 * 1024 * 1024;

export { WholeFileError };

export type ReadWholeFileReport = {
  ranged: boolean;
  peakConnections: number;
  requests: number;
  /** `Content-Type` первого ответа. */
  mime: string;
  /** 206 — сервер отдавал диапазоны, 200 — целиком одним потоком. */
  status: number;
  /** Начало файла: по нему проверяется сигнатура контейнера. */
  head: Uint8Array;
};

export function isShortFile(actual: number, expected: number): boolean {
  if (!(expected > 0) || actual < 0 || !Number.isFinite(actual) || !Number.isFinite(expected)) return false;
  const tolerance = Math.max(4096, Math.floor(expected * 0.005));
  return actual + tolerance < expected;
}

/**
 * Скачивает файл в память. Один проход: проверка «это медиа?» больше не делает
 * отдельный запрос — первые байты ответа идут и в проверку, и в файл.
 *
 * Параллельность включается только там, где сервер реально отдаёт `206` и
 * `Accept-Ranges`. Иначе загрузка идёт одним соединением по уже открытому
 * телу: так же быстро, как раньше, но без лишнего запроса.
 */
export async function readWholeFile(
  url: string,
  options: {
    fetchImpl?: typeof fetch;
    expectedBytes?: number;
    referrer?: string;
    maxBytes?: number;
    connections?: number;
    startConnections?: number;
    /** Размер куска: в основном для тестов и очень больших файлов. */
    chunkSize?: number;
    attempts?: number;
    signal?: AbortSignal;
    onProgress?: (received: number, total?: number) => void;
    onReport?: (report: ReadWholeFileReport) => void;
  } = {},
): Promise<{ bytes: Uint8Array; total: number; report: ReadWholeFileReport }> {
  const maxBytes = options.maxBytes ?? MAX_IN_MEMORY_BYTES;
  const result = await downloadSegmented(url, {
    fetchImpl: options.fetchImpl,
    referrer: options.referrer,
    expectedBytes: options.expectedBytes,
    maxBytes,
    signal: options.signal,
    connections: Math.min(options.connections ?? DEFAULT_CONNECTIONS, MAX_CONNECTIONS),
    startConnections: options.startConnections,
    chunkSize: options.chunkSize,
    attempts: options.attempts,
    onProgress: options.onProgress,
  });
  const bytes = result.bytes ?? new Uint8Array();
  const total = bytes.byteLength || result.size;
  if (options.expectedBytes && isShortFile(total, options.expectedBytes)) {
    throw new WholeFileError(
      `Сервер отдал ${formatBytes(total) ?? `${total} Б`} из ${formatBytes(options.expectedBytes)}. Это не весь ролик.`,
      'Нажмите «Повторить». Если сервер отдаёт только кусок, который уже открыл плеер, целого файла по этому адресу нет.',
      'incomplete',
    );
  }
  const report: ReadWholeFileReport = {
    ranged: result.ranged,
    peakConnections: result.peakConnections,
    requests: result.requests,
    mime: result.mime,
    status: result.status,
    head: result.head,
  };
  options.onReport?.(report);
  options.onProgress?.(total, total);
  return { bytes, total, report };
}
