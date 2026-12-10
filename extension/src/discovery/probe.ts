import type { DiagnosticCode, DrmState, ValidationState } from '../common/types';
import { isExpiredUrl } from '../common/url-utils';
import { contentLengthOf, readPrefix, sniffMedia } from './media-sniff';
import { credentialsFor } from '../background/http';

export type ProbeResult = {
  ok: boolean;
  validation: ValidationState;
  code?: DiagnosticCode;
  status?: number;
  mime?: string;
  contentLength?: number;
  message: string;
  action: string;
  container?: string;
};

const PROBE_HEAD_MS = 8_000;
const PROBE_BODY_MS = 2_000;
const SMALL_BODY = 64 * 1024;

/**
 * Проверка источника.
 *
 * Проверка намеренно дешёвая: один запрос диапазона `bytes=0-31`. Тело, если
 * сервер прислал его целиком (игнорируя `Range`), обрывается сразу после
 * первых байт, поэтому «проверка» не превращается в скачивание ролика. Кеш
 * браузера не отключается: следующие 32 байта при реальной загрузке возьмутся
 * из кеша, а не из сети.
 */
export async function probeMedia(url: string, fetchImpl: typeof fetch = fetch, now = Date.now(), referrer = ''): Promise<ProbeResult> {
  if (url.startsWith('blob:') || url.startsWith('data:')) {
    return {
      ok: false,
      validation: 'error',
      code: 'BLOB_MSE',
      message: 'Это blob или data URL, а не файл на сервере.',
      action: 'Найдите сетевой MP4, WebM, HLS или DASH. Адрес blob: сам по себе не скачивается.',
    };
  }
  if (isExpiredUrl(url, now)) {
    return {
      ok: false,
      validation: 'expired',
      code: 'EXPIRED_LINK',
      message: 'Срок действия ссылки уже прошёл.',
      action: 'Запустите воспроизведение на странице, чтобы получить новую ссылку. Расширение не обновляет чужие подписи.',
    };
  }

  const controller = new AbortController();
  const headTimer = setTimeout(() => controller.abort(), PROBE_HEAD_MS);
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: { Range: 'bytes=0-31' },
      credentials: credentialsFor(url, referrer),
      redirect: 'follow',
      signal: controller.signal,
      referrer: referrer || undefined,
    });
  } catch (error) {
    clearTimeout(headTimer);
    if (controller.signal.aborted) {
      return {
        ok: false,
        validation: 'error',
        code: 'NETWORK_ERROR',
        message: 'Сервер не прислал заголовки файла за 8 секунд.',
        action: 'Повторите попытку. Если ролик на странице идёт, ссылка могла устареть: запустите воспроизведение ещё раз.',
      };
    }
    const cause = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      validation: 'error',
      code: 'NETWORK_ERROR',
      message: `Не удалось выполнить проверочный запрос: ${cause}`,
      action: 'Проверьте соединение и разрешение на домен. Если страница открывает ролик, перезагрузите её с мониторингом.',
    };
  }

  const status = response.status;
  const mime = (response.headers.get('content-type') || '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
  const expiredHeader = (response.headers.get('x-link-expired') || '').toLowerCase() === 'true';
  const declaredLength = contentLengthOf(response.headers, status);
  if (expiredHeader || (status === 403 && isExpiredUrl(url, now)) || status === 410) {
    finishProbe(controller, headTimer);
    return {
      ok: false,
      validation: 'expired',
      code: 'EXPIRED_LINK',
      status,
      mime,
      message: 'Ссылка просрочена или сервер отклонил подпись.',
      action: 'Запустите воспроизведение ещё раз. Расширение не выписывает новые токены и не обходит отказ сервера.',
    };
  }
  if (status === 401 || status === 403) {
    finishProbe(controller, headTimer);
    return {
      ok: false,
      validation: 'forbidden',
      code: 'HTTP_401_403',
      status,
      mime,
      message: `Сервер отклонил доступ (HTTP ${status}).`,
      action: 'Нужны cookie или права этой вкладки. Обновите страницу. Авторизация и платный доступ не обходятся.',
    };
  }
  if (status === 404) {
    finishProbe(controller, headTimer);
    return {
      ok: false,
      validation: 'not-found',
      code: 'HTTP_404',
      status,
      mime,
      message: 'Файл не найден (HTTP 404).',
      action: 'Адрес не существует. Перезагрузите страницу с мониторингом, чтобы поймать новый URL.',
    };
  }
  if (status >= 400 || status === 0) {
    finishProbe(controller, headTimer);
    return {
      ok: false,
      validation: 'error',
      code: 'NETWORK_ERROR',
      status,
      mime,
      message: `Сервер вернул ошибку HTTP ${status}.`,
      action: 'Повторите попытку. Если ошибка сохраняется, источник сейчас недоступен.',
    };
  }
  if (mime.startsWith('text/html') || mime.startsWith('application/xhtml')) {
    finishProbe(controller, headTimer);
    return {
      ok: false,
      validation: 'error',
      code: 'CORS_OR_HEADER_RESTRICTION',
      status,
      mime,
      message: 'Сервер вернул HTML-страницу вместо видеофайла. Скачивание остановлено, чтобы не сохранить страницу под видом ролика.',
      action: 'Сервер отдал HTML вместо видео. Скачивание отменено. Запустите ролик и повторите, пока ссылка действительна.',
    };
  }

  const headerLength = Number(response.headers.get('content-length'));
  const smallBody = status === 206 || (Number.isFinite(headerLength) && headerLength > 0 && headerLength <= SMALL_BODY);
  if (!smallBody) {
    void response.body?.cancel().catch(() => undefined);
    finishProbe(controller, headTimer);
    return decisionFromHeaders(status, mime, declaredLength);
  }

  let bytes: Uint8Array | null = null;
  const bodyTimer = setTimeout(() => controller.abort(), PROBE_BODY_MS);
  try {
    bytes = await Promise.race([
      readPrefix(response, 32),
      new Promise<null>((resolve) => {
        controller.signal.addEventListener('abort', () => resolve(null), { once: true });
      }),
    ]);
  } catch {
    bytes = null;
  } finally {
    finishProbe(controller, headTimer, bodyTimer);
  }
  if (!bytes || bytes.length === 0) return decisionFromHeaders(status, mime, declaredLength);

  const sniff = sniffMedia(bytes, mime);
  if (!sniff.ok) {
    return {
      ok: false,
      validation: 'error',
      code: sniff.looksLikeHtml ? 'CORS_OR_HEADER_RESTRICTION' : undefined,
      status,
      mime,
      message: sniff.reason,
      action: sniff.looksLikeHtml
        ? 'Сервер отдал HTML вместо видео. Скачивание отменено. Запустите ролик и повторите, пока ссылка действительна.'
        : 'Проверка содержимого не подтвердила медиафайл. Повторите после начала воспроизведения.',
    };
  }
  return {
    ok: true,
    validation: 'valid',
    status,
    mime: sniff.mime || mime,
    contentLength: declaredLength,
    container: sniff.container,
    message: sniff.reason,
    action: 'Файл подтверждён, можно сохранять.',
  };
}

function finishProbe(controller: AbortController, ...timers: Array<ReturnType<typeof setTimeout>>): void {
  for (const timer of timers) clearTimeout(timer);
  controller.abort();
}

function decisionFromHeaders(status: number, mime: string, contentLength?: number): ProbeResult {
  const media = mime.startsWith('video/') || mime.startsWith('audio/') || mime === 'application/vnd.apple.mpegurl' || mime === 'application/dash+xml' || mime === 'application/x-mpegurl';
  if (media) {
    return {
      ok: true,
      validation: 'valid',
      status,
      mime,
      contentLength,
      message: 'Сервер не отдал начало отдельно. Тип ответа указывает на медиа, поэтому файл целиком на проверке не скачивается.',
      action: 'Файл подтверждён по заголовкам, можно сохранять.',
    };
  }
  return {
    ok: false,
    validation: 'error',
    status,
    mime,
    code: 'NETWORK_ERROR',
    message: 'Сервер начал отдавать весь файл и не подтвердил, что это видео.',
    action: 'Запустите воспроизведение и повторите. Проверка не скачивает ролик целиком.',
  };
}

export function mergeDrm(current: DrmState, next?: DrmState): DrmState {
  const rank: Record<DrmState, number> = { confirmed: 4, suspected: 3, unknown: 2, none: 1 };
  const incoming = next ?? 'none';
  return rank[incoming] > rank[current] ? incoming : current;
}
