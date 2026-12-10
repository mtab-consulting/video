/**
 * Статусы загрузки, которые формируются не в service worker.
 *
 * Часть загрузки в Chrome идёт в offscreen-документе: там нет ни session
 * storage, ни доступа к задаче, поэтому наружу уходит только ответ на
 * сообщение. Если такой ответ теряет диагностику (например, «сервер не
 * поддерживает Range»), карточка показывает чистый успех, и причина отката на
 * одно соединение пропадает. Модуль чистый: форма ответа и правило переноса
 * проверяются юнит-тестом без расширения, а текст предупреждения живёт в
 * одном месте.
 */
import type { DownloadTask } from './types';

/** Успех без вреда для файла: он скачан целиком, просто одним соединением. */
export const RANGE_FALLBACK_WARNING = 'Сервер не поддерживает докачку по Range: файл скачан одним соединением.';

/** Ответ offscreen-документа на `OFFSCREEN_SAVE`. */
export type OffscreenSaveResult = {
  ok?: boolean;
  error?: string;
  action?: string;
  code?: string;
  objectUrl?: string;
  filename?: string;
  size?: number;
  total?: number;
  /** `false` — сервер отдал файл целиком одним соединением. */
  ranged?: boolean;
  /** Готовое замечание к целому файлу; ошибкой не является. */
  warning?: string;
};

/** Замечание к сохранённому файлу. `undefined` — сказать нечего. */
export function saveWarning(result: { ok?: boolean; ranged?: boolean }): string | undefined {
  if (result.ok === false) return undefined;
  return result.ranged === false ? RANGE_FALLBACK_WARNING : undefined;
}

/**
 * Ответ «файл сохранён» из offscreen-документа. Признак `ranged` едет вместе с
 * файлом: без него service worker не знает, что сервер проигнорировал `Range`.
 */
export function wholeFileSaveResult(input: {
  objectUrl: string;
  filename?: string;
  size: number;
  total: number;
  ranged: boolean;
}): OffscreenSaveResult {
  const warning = saveWarning({ ok: true, ranged: input.ranged });
  return {
    ok: true,
    objectUrl: input.objectUrl,
    filename: input.filename,
    size: input.size,
    total: input.total,
    ranged: input.ranged,
    ...(warning ? { warning } : {}),
  };
}

/**
 * Переносит замечание из ответа в задачу. Трогает только `warning`: состояние,
 * `error` и `action` остаются за вызывающим кодом, поэтому успешная загрузка
 * не может превратиться в ошибку из-за подсказки.
 */
export function applySaveStatus(
  task: Pick<DownloadTask, 'warning'>,
  result: { ok?: boolean; ranged?: boolean; warning?: string },
): void {
  if (result.ok === false) return;
  const warning = typeof result.warning === 'string' && result.warning ? result.warning : saveWarning(result);
  if (warning) task.warning = warning;
  else delete task.warning;
}
