import { formatBytes } from '../common/format';
import { fullFileSize } from '../discovery/media-sniff';

export const MAX_IN_MEMORY_BYTES = 512 * 1024 * 1024;

export class WholeFileError extends Error {
  constructor(
    message: string,
    readonly action: string,
    readonly code: 'incomplete' | 'too-large' | 'http' | 'network',
  ) {
    super(message);
    this.name = 'WholeFileError';
  }
}

export function isShortFile(actual: number, expected: number): boolean {
  if (!(expected > 0) || actual < 0 || !Number.isFinite(actual) || !Number.isFinite(expected)) return false;
  const tolerance = Math.max(4096, Math.floor(expected * 0.005));
  return actual + tolerance < expected;
}

export async function readWholeFile(
  url: string,
  options: {
    fetchImpl?: typeof fetch;
    expectedBytes?: number;
    referrer?: string;
    maxBytes?: number;
    onProgress?: (received: number, total?: number) => void;
  } = {},
): Promise<{ bytes: Uint8Array; total?: number }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxBytes = options.maxBytes ?? MAX_IN_MEMORY_BYTES;
  const chunks: Uint8Array[] = [];
  let received = 0;

  const remember = (data: Uint8Array, total?: number): void => {
    if (data.byteLength === 0) return;
    if (received + data.byteLength > maxBytes) {
      throw new WholeFileError(
        `Файл больше ${formatBytes(maxBytes) ?? 'лимита памяти'}. Собрать его целиком в расширении нельзя.`,
        'Расширение передаст адрес загрузчику браузера. Если тот сохранит только фрагмент, здесь будет указан фактический размер.',
        'too-large',
      );
    }
    chunks.push(data);
    received += data.byteLength;
    options.onProgress?.(received, total);
  };

  let response: Response;
  try {
    response = await fetchImpl(url, requestInit(options.referrer));
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    throw new WholeFileError(
      `Не удалось скачать файл: ${cause}`,
      'Проверьте соединение и разрешение на домен. Повтор не зависит от открытой вкладки.',
      'network',
    );
  }

  if (response.status === 401 || response.status === 403) {
    throw new WholeFileError(
      `Сервер отклонил скачивание (HTTP ${response.status}).`,
      'Обновите страницу и запустите ролик. Авторизация не обходится.',
      'http',
    );
  }
  if (response.status === 404) {
    throw new WholeFileError(
      'Файл не найден (HTTP 404).',
      'Перезагрузите страницу с мониторингом: у ролика мог появиться новый адрес.',
      'http',
    );
  }
  if (response.status >= 400 || response.status === 0) {
    throw new WholeFileError(
      `Сервер вернул HTTP ${response.status} вместо файла.`,
      'Повторите попытку. Если ссылка короткая, запустите воспроизведение ещё раз.',
      'http',
    );
  }

  const stated = fullFileSize(response.status, response.headers.get('content-range') || undefined, response.headers.get('content-length') || undefined);
  const expected = positive(options.expectedBytes);
  let total = stated && expected ? Math.max(stated, expected) : stated ?? expected;
  if (total && total > maxBytes) {
    throw new WholeFileError(
      `Файл ${formatBytes(total)} больше объёма, который расширение может собрать само.`,
      'Сохранение пойдёт через загрузки браузера. Если файл окажется короче, это будет сказано прямо.',
      'too-large',
    );
  }

  await consume(response, total, remember);
  let guard = 0;
  while (total && isShortFile(received, total) && guard < 64) {
    guard += 1;
    const before = received;
    let next: Response;
    try {
      next = await fetchImpl(url, requestInit(options.referrer, `bytes=${received}-`));
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      throw new WholeFileError(
        `Загрузка оборвалась на ${formatBytes(received) ?? received} из ${formatBytes(total)}: ${cause}`,
        'Нажмите «Повторить». Уже скачанный фрагмент не считается готовым роликом.',
        'network',
      );
    }
    if (next.status >= 400) break;
    const stated = fullFileSize(next.status, next.headers.get('content-range') || undefined, next.headers.get('content-length') || undefined);
    if (stated && stated > (total ?? 0)) total = stated;
    const piece = new Uint8Array(await next.arrayBuffer());
    const start = rangeStart(next.headers.get('content-range'));
    if (total && piece.byteLength === total) {
      chunks.length = 0;
      received = 0;
      remember(piece, total);
    } else if (start != null && start < received) {
      remember(piece.subarray(Math.min(piece.byteLength, received - start)), total);
    } else {
      remember(piece, total);
    }
    if (received === before) break;
  }

  if (total && isShortFile(received, total)) {
    throw new WholeFileError(
      `Сервер отдал ${formatBytes(received) ?? `${received} Б`} из ${formatBytes(total)}. Это не весь ролик.`,
      'Нажмите «Повторить». Если сервер отдаёт только кусок, который уже открыл плеер, целого файла по этому адресу нет.',
      'incomplete',
    );
  }

  const bytes = concat(chunks, received);
  options.onProgress?.(bytes.byteLength, total ?? bytes.byteLength);
  return { bytes, total: total ?? bytes.byteLength };
}

async function consume(
  response: Response,
  total: number | undefined,
  remember: (data: Uint8Array, total?: number) => void,
): Promise<void> {
  const reader = response.body?.getReader();
  if (!reader) {
    remember(new Uint8Array(await response.arrayBuffer()), total);
    return;
  }
  while (true) {
    const step = await reader.read();
    if (step.done) break;
    remember(step.value.slice(), total);
  }
}

function requestInit(referrer?: string, range?: string): RequestInit {
  const headers = new Headers();
  if (range) headers.set('Range', range);
  const init: RequestInit = {
    method: 'GET',
    cache: 'no-store',
    credentials: 'include',
    redirect: 'follow',
    headers,
  };
  if (referrer) {
    init.referrer = referrer;
    init.referrerPolicy = 'strict-origin-when-cross-origin';
  }
  return init;
}

function rangeStart(value: string | null): number | undefined {
  const match = /bytes\s+(\d+)-/i.exec(value || '');
  if (!match) return undefined;
  const start = Number(match[1]);
  return Number.isFinite(start) ? start : undefined;
}

function positive(value: number | undefined): number | undefined {
  return value != null && Number.isFinite(value) && value > 0 ? value : undefined;
}

function concat(chunks: Uint8Array[], size: number): Uint8Array {
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
