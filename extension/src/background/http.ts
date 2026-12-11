import { abortedError, networkFailure } from '../common/download-errors';

/**
 * Общий HTTP-слой загрузок: заголовки, повторы и отказ от лишних cookie.
 *
 * Правила (по мотивам aria2/yt-dlp, но без слепого копирования):
 * - повторяем только сетевые ошибки, 408, 425, 429 и 5xx; 401/403/404/416 —
 *   окончательные ответы, их повтор бессмысленно жжёт трафик;
 * - backoff экспоненциальный, с учётом `Retry-After`, без «молчаливых» пауз
 *   больше 8 секунд; сетевой срыв ждёт дольше ответа 5xx: после сна или смены
 *   сети соединению нужны секунды, а не сотни миллисекунд;
 * - заголовки ответа ждём не дольше `HEADERS_TIMEOUT_MS`: «мёртвый» сокет после
 *   пробуждения иначе держит загрузку до сетевого таймаута браузера (минуты);
 * - `Range` запрашиваем одним диапазоном: такие запросы CORS-safelisted;
 * - cookie отправляем только на свой origin страницы. Третьему CDN они обычно
 *   не нужны, а `credentials: 'include'` ломает CORS с `Access-Control-Allow-Origin: *`
 *   и не даёт браузеру переиспользовать соединение и кеш;
 * - кеш браузера не отключаем: повторный запрос того же диапазона (ретрай,
 *   продолжение) должен браться из кеша, а не из сети.
 */

export type FetchContext = {
  fetchImpl?: typeof fetch;
  referrer?: string;
  signal?: AbortSignal;
  /** Первая пауза перед повтором после сетевого срыва; дальше удваивается. */
  networkRetryBaseMs?: number;
  headersTimeoutMs?: number;
};

export type RetryInfo = {
  attempt: number;
  delayMs: number;
  status?: number;
  error?: string;
};

export const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
/** Попыток на один запрос, включая первую. */
export const DEFAULT_ATTEMPTS = 4;
const MAX_DELAY_MS = 8_000;
const BASE_DELAY_MS = 200;
const NETWORK_BASE_DELAY_MS = 500;
const HEADERS_TIMEOUT_MS = 30_000;

export function rangeHeader(start: number, endInclusive: number): string {
  return `bytes=${start}-${endInclusive}`;
}

/** Открытый диапазон `bytes=N-`: сервер сам решит, где конец файла. */
export function openRangeHeader(start: number): string {
  return `bytes=${start}-`;
}

/** Cookie нужны только своему сайту; на чужой CDN они не нужны и вредят. */
export function credentialsFor(url: string, referrer?: string): RequestCredentials {
  if (!referrer) return 'omit';
  try {
    return new URL(url).origin === new URL(referrer).origin ? 'include' : 'omit';
  } catch {
    return 'omit';
  }
}

export function requestInitFor(ctx: FetchContext, url: string, range?: string, cache: RequestCache = 'default'): RequestInit {
  const headers = new Headers();
  if (range) headers.set('Range', range);
  const init: RequestInit = {
    method: 'GET',
    cache,
    credentials: credentialsFor(url, ctx.referrer),
    redirect: 'follow',
    headers,
  };
  if (ctx.signal) init.signal = ctx.signal;
  if (ctx.referrer) {
    init.referrer = ctx.referrer;
    init.referrerPolicy = 'strict-origin-when-cross-origin';
  }
  return init;
}

export function retryDelay(header: string | null, fallback: number): number {
  if (!header) return fallback;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_DELAY_MS);
  const date = Date.parse(header);
  if (Number.isFinite(date)) return Math.min(Math.max(0, date - Date.now()), MAX_DELAY_MS);
  return fallback;
}

export function backoffDelay(attempt: number): number {
  return Math.min(BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1), MAX_DELAY_MS);
}

/** 0,5 → 1 → 2 с между четырьмя попытками: секунды, чтобы сеть вернулась после сна. */
export function networkBackoffDelay(attempt: number, base = NETWORK_BASE_DELAY_MS): number {
  return Math.min(base * 2 ** Math.max(0, attempt - 1), MAX_DELAY_MS);
}

/**
 * Сигнал одной попытки: общий сигнал отмены плюс таймер на заголовки. Таймер
 * снимается, как только пришёл ответ, а связь с отменой остаётся — тело ответа
 * по-прежнему обрывается кнопкой «Отменить».
 */
function attemptSignal(outer: AbortSignal | undefined, timeoutMs: number): { signal?: AbortSignal; timedOut: () => boolean; done: () => void } {
  const anyOf = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  if (!(timeoutMs > 0) || typeof anyOf !== 'function') return { signal: outer, timedOut: () => false, done: () => undefined };
  const timer = new AbortController();
  let fired = false;
  const handle = setTimeout(() => {
    fired = true;
    timer.abort();
  }, timeoutMs);
  return {
    signal: anyOf.call(AbortSignal, outer ? [outer, timer.signal] : [timer.signal]),
    timedOut: () => fired,
    done: () => clearTimeout(handle),
  };
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortedError());
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortedError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export type FetchResponseOptions = FetchContext & {
  range?: string;
  cache?: RequestCache;
  /** Сколько раз пробуем всего, включая первый запрос. */
  attempts?: number;
  onRetry?: (info: RetryInfo) => void;
};

/**
 * GET с повторами только там, где повтор имеет смысл. Ответ с 4xx возвращается
 * как есть: пусть вызывающий покажет «нет доступа» вместо десяти попыток.
 */
export async function fetchMediaResponse(url: string, options: FetchResponseOptions = {}): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const attempts = Math.max(1, options.attempts ?? DEFAULT_ATTEMPTS);
  const headersTimeoutMs = options.headersTimeoutMs ?? HEADERS_TIMEOUT_MS;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (options.signal?.aborted) throw abortedError();
    const guard = attemptSignal(options.signal, headersTimeoutMs);
    let response: Response;
    try {
      response = await fetchImpl(url, requestInitFor({ ...options, signal: guard.signal }, url, options.range, options.cache ?? 'default'));
    } catch (error) {
      if (options.signal?.aborted) throw abortedError();
      lastError = guard.timedOut() ? new Error(`нет ответа за ${Math.max(1, Math.ceil(headersTimeoutMs / 1000))} с`) : error;
      if (attempt === attempts) break;
      const delayMs = networkBackoffDelay(attempt, options.networkRetryBaseMs);
      options.onRetry?.({ attempt, delayMs, error: lastError instanceof Error ? lastError.message : String(lastError) });
      await sleep(delayMs, options.signal);
      continue;
    } finally {
      guard.done();
    }
    if (RETRY_STATUS.has(response.status) && attempt < attempts) {
      const delayMs = retryDelay(response.headers.get('retry-after'), backoffDelay(attempt));
      void response.body?.cancel().catch(() => undefined);
      options.onRetry?.({ attempt, delayMs, status: response.status });
      await sleep(delayMs, options.signal);
      continue;
    }
    return response;
  }
  throw networkFailure(url, lastError, attempts);
}

export type ContentRange = { start: number; end: number; total?: number };

export function parseContentRange(value: string | null | undefined): ContentRange | undefined {
  if (!value) return undefined;
  const match = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(value);
  if (!match) return undefined;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === '*' ? undefined : Number(match[3]);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return undefined;
  return { start, end, total: total != null && Number.isFinite(total) ? total : undefined };
}

export function acceptsByteRanges(response: Response): boolean {
  if (response.status === 206) return true;
  return (response.headers.get('accept-ranges') || '').toLowerCase().includes('bytes');
}
