import type { DiagnosticCode, DrmState, ValidationState } from '../common/types';
import { isExpiredUrl } from '../common/url-utils';
import { contentLengthOf, readPrefix, sniffMedia } from './media-sniff';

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

export async function probeMedia(url: string, fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<ProbeResult> {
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

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: { Range: 'bytes=0-31' },
      credentials: 'include',
      redirect: 'follow',
      cache: 'no-store',
    });
  } catch (error) {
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
  if (expiredHeader || (status === 403 && isExpiredUrl(url, now)) || status === 410) {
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

  const bytes = await readPrefix(response, 32);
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
    contentLength: contentLengthOf(response.headers, status),
    container: sniff.container,
    message: sniff.reason,
    action: 'Файл подтверждён, можно сохранять.',
  };
}

export function mergeDrm(current: DrmState, next?: DrmState): DrmState {
  const rank: Record<DrmState, number> = { confirmed: 4, suspected: 3, unknown: 2, none: 1 };
  const incoming = next ?? 'none';
  return rank[incoming] > rank[current] ? incoming : current;
}
