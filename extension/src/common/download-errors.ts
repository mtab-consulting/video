/**
 * Ошибка скачивания, которую можно показать человеку: сообщение, что сделать и
 * машинный код. Живёт отдельно от `whole-file.ts`, чтобы загрузчик фрагментов
 * и HLS-сборщик не зависели друг от друга циклически.
 */
export type WholeFileErrorCode = 'incomplete' | 'too-large' | 'http' | 'network' | 'aborted';

export class WholeFileError extends Error {
  constructor(
    message: string,
    readonly action: string,
    readonly code: WholeFileErrorCode,
    /** Адрес запроса, который сорвался: фон по нему проверяет доступ к домену. */
    readonly url?: string,
  ) {
    super(message);
    this.name = 'WholeFileError';
  }
}

export function abortedError(): WholeFileError {
  return new WholeFileError(
    'Загрузка отменена.',
    'Нажмите «Скачать» ещё раз, если файл нужен.',
    'aborted',
  );
}

function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

function times(count: number): string {
  const tail = count % 100;
  if (tail >= 12 && tail <= 14) return `${count} раз`;
  return count % 10 >= 2 && count % 10 <= 4 ? `${count} раза` : `${count} раз`;
}

/**
 * Запрос не получил ответа: сокет оборван, сервер молчит или браузер скрыл
 * ответ (CORS). Причину браузера оставляем в скобках — по ней видно, что
 * именно сказал Firefox или Chrome, но читать сообщение можно и без неё.
 */
export function networkFailure(url: string, cause: unknown, attempts: number): WholeFileError {
  const reason = cause instanceof Error ? cause.message : cause ? String(cause) : '';
  return new WholeFileError(
    `Не удалось получить данные от ${hostOf(url)}: соединение срывалось ${times(Math.max(1, attempts))} подряд${reason ? ` (${reason})` : ''}.`,
    'Проверьте соединение и нажмите «Повторить». Если в новой вкладке тот же ролик скачивается, ссылка в этой вкладке устарела: обновите страницу и запустите ролик.',
    'network',
    url,
  );
}

/**
 * Тот же срыв, но у расширения нет доступа к домену файла. Тогда запрос идёт
 * по правилам CORS, и любой отказ сервера без CORS-заголовков (403 просроченной
 * подписи, 429, 5xx) браузер отдаёт как «NetworkError»: настоящий статус скрыт.
 */
export function hiddenResponseFailure(url: string): WholeFileError {
  const host = hostOf(url);
  return new WholeFileError(
    `Сервер ${host} не отдал файл, а браузер скрыл его ответ: у расширения нет доступа к ${host}.`,
    `Нажмите «Разрешить доступ» для ${host} в панели и повторите — тогда будет видна настоящая причина. Если вкладка открыта давно, обновите страницу и запустите ролик: ссылка могла устареть.`,
    'network',
    url,
  );
}

/** Сетевой срыв `fetch` или чтения тела, а не отмена и не наша ошибка. */
export function isNetworkReject(error: unknown): boolean {
  if (error instanceof WholeFileError) return false;
  if (error instanceof DOMException && error.name === 'AbortError') return false;
  return error instanceof TypeError || (error instanceof DOMException && error.name === 'NetworkError');
}
