import type { DiagnosticCode, DiagnosticItem, PermissionGap, TabSession } from './types';

const ORDER: DiagnosticCode[] = [
  'PERMISSION_REQUIRED',
  'DRM_PROTECTED',
  'EXPIRED_LINK',
  'HTTP_401_403',
  'HTTP_404',
  'NETWORK_ERROR',
  'CORS_OR_HEADER_RESTRICTION',
  'BLOB_MSE',
  'MANIFEST_DETECTED',
  'AUDIO_VIDEO_SEPARATE',
  'DOWNLOAD_LIMITATION',
  'LIVE_WINDOW_ONLY',
  'HOOK_ATTACHED_TOO_LATE',
  'WAITING_FOR_PLAYBACK',
  'NO_MEDIA_DOM',
  'SITE_IMPORT_AVAILABLE',
];

export function playerKeepsBytes(pageUrl: string): boolean {
  try {
    const host = new URL(pageUrl).hostname;
    return host === 'youtu.be' || /(^|\.)youtube\.com$/.test(host) || /(^|\.)youtube-nocookie\.com$/.test(host);
  } catch {
    return false;
  }
}

function hostOf(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

export function permissionDiagnostic(origin: string, reason: string, kind?: PermissionGap['kind']): DiagnosticItem {
  const host = hostOf(origin);
  if (kind === 'download') {
    return {
      code: 'PERMISSION_REQUIRED',
      subject: origin,
      title: 'Нет доступа к серверу видео',
      detail: `Файл идёт с ${host}, а доступа к этому домену у расширения нет. Поэтому отказ сервера браузер показывает только как сетевую ошибку. ${reason}`,
      action: `Разрешите доступ к ${host} и нажмите «Повторить». Разрешение остаётся в браузере и никуда не отправляется.`,
    };
  }
  return {
    code: 'PERMISSION_REQUIRED',
    subject: origin,
    title: 'Нет доступа к встроенному источнику',
    detail: `Не удалось просканировать встроенный плеер: требуется доступ к домену ${host}. ${reason}`,
    action: `Разрешите доступ к ${host}. Разрешение остаётся в браузере и никуда не отправляется.`,
  };
}

export function buildDiagnostics(session: TabSession): DiagnosticItem[] {
  const items: DiagnosticItem[] = [];
  const active = session.candidates.filter((candidate) => !candidate.archived);
  const visible = active.filter((candidate) => !candidate.suppressed);
  const hiddenSegments = active.filter((candidate) => candidate.suppressed);

  const seenOrigins = new Set<string>();
  for (const frame of session.inaccessibleFrames) {
    if (seenOrigins.has(frame.origin)) continue;
    seenOrigins.add(frame.origin);
    items.push(permissionDiagnostic(frame.origin, frame.reason));
  }
  for (const gap of session.permissionGaps) {
    if (seenOrigins.has(gap.origin)) continue;
    seenOrigins.add(gap.origin);
    items.push(permissionDiagnostic(gap.origin, gap.reason, gap.kind));
  }

  if (visible.some((candidate) => candidate.drm === 'confirmed' || candidate.drm === 'suspected')) {
    items.push({
      code: 'DRM_PROTECTED',
      title: 'Поток защищён DRM',
      detail: 'Обнаружены признаки EME или ContentProtection. Прямое сохранение и обход защиты не выполняются.',
      action: 'Скачивание этого источника недоступно. Расширение не извлекает ключи и не обходит доступ.',
    });
  }

  if (active.some((candidate) => candidate.validation === 'expired' || candidate.diagnosticCodes?.includes('EXPIRED_LINK'))) {
    items.push({
      code: 'EXPIRED_LINK',
      title: 'Ссылка просрочена',
      detail: 'В адресе истёк параметр срока действия или сервер пометил ссылку как просроченную.',
      action: 'Запустите воспроизведение ещё раз, чтобы страница получила новую ссылку. Токены доступа расширение не обновляет.',
    });
  }

  if (active.some((candidate) => candidate.httpStatus === 401 || candidate.httpStatus === 403 || candidate.validation === 'forbidden')) {
    items.push({
      code: 'HTTP_401_403',
      title: 'Сервер отклонил доступ',
      detail: 'Медиаадрес ответил HTTP 401 или 403.',
      action: 'Обновите страницу и повторите воспроизведение. Если ролик доступен только после входа, откройте его в этой вкладке. Авторизация не обходится.',
    });
  }

  if (active.some((candidate) => candidate.httpStatus === 404 || candidate.validation === 'not-found')) {
    items.push({
      code: 'HTTP_404',
      title: 'Файл не найден',
      detail: 'Сервер вернул HTTP 404 для медиаадреса.',
      action: 'Перезагрузите страницу с мониторингом: плеер мог уже запросить другой адрес.',
    });
  }

  if (active.some((candidate) => candidate.diagnosticCodes?.includes('NETWORK_ERROR'))) {
    items.push({
      code: 'NETWORK_ERROR',
      title: 'Сетевая ошибка медиазапроса',
      detail: 'Браузер сообщил об ошибке загрузки адреса, похожего на видео.',
      action: 'Проверьте соединение. Если ролик на странице открывается, перезагрузите её с мониторингом и запустите воспроизведение.',
    });
  }

  if (active.some((candidate) => candidate.diagnosticCodes?.includes('CORS_OR_HEADER_RESTRICTION'))) {
    items.push({
      code: 'CORS_OR_HEADER_RESTRICTION',
      title: 'Ответ ограничен заголовками',
      detail: 'Проверочный запрос не смог подтвердить медиа: сервер ограничил метод, заголовки или подставил другую страницу.',
      action: 'Разрешите доступ к домену CDN и повторите сразу после воспроизведения. Referer и cookie расширения могут отличаться от запроса страницы.',
    });
  }

  const manifestFound = visible.some((candidate) => candidate.sourceType === 'hls' || candidate.sourceType === 'dash');
  if (visible.some((candidate) => candidate.sourceType === 'media-source' || (candidate.url ?? '').startsWith('blob:'))) {
    const closed = !manifestFound && playerKeepsBytes(session.pageUrl);
    items.push({
      code: 'BLOB_MSE',
      title: 'Плеер использует blob или MediaSource',
      detail: manifestFound
        ? 'currentSrc указывает на blob:. Это память плеера, а не файл. Сетевой манифест уже есть в списке.'
        : closed
          ? 'currentSrc указывает на blob:. Это память плеера YouTube. Страница не отдаёт файл, m3u8 или mpd.'
          : 'currentSrc указывает на blob:. Это не готовый файл. Сами байты бывают в сетевом манифесте, а не в blob URI.',
      action: manifestFound
        ? 'Ориентируйтесь на карточку HLS или DASH. Blob URI скачивать не нужно.'
        : closed
          ? 'В blob нет байтов, это MediaSource. Импорт YouTube в этой сборке выключен. Откройте редактор и выберите свой файл.'
          : 'Если в списке только blob и это готовый файл в памяти страницы, нажмите «Скачать». Иначе перезагрузите с мониторингом: на части сайтов появится m3u8, mpd или MP4.',
    });
  }

  if (manifestFound) {
    items.push({
      code: 'MANIFEST_DETECTED',
      title: 'Найден манифест потока',
      detail: 'Адрес HLS или DASH распознан как один ролик. Отдельные сегменты .ts и .m4s в список роликов не выводятся.',
      action: 'Для законченного HLS нажмите «Собрать». Для прямого эфира HLS нажмите «Записать»: сохранится только то, что доступно с этого момента. DASH не собирается.',
    });
  }

  if (visible.some((candidate) => candidate.diagnosticCodes?.includes('LIVE_WINDOW_ONLY'))) {
    items.push({
      code: 'LIVE_WINDOW_ONLY',
      title: 'Прямой эфир или скользящее окно',
      detail: 'У плейлиста нет конца. Сегменты, которые уже вышли из окна, сервер больше не отдаёт.',
      action: 'Для HLS нажмите «Записать» и затем «Стоп». В файл попадёт только текущее окно и новые сегменты. DASH-эфир не записывается.',
    });
  }

  if (visible.some((candidate) => candidate.diagnosticCodes?.includes('AUDIO_VIDEO_SEPARATE'))) {
    items.push({
      code: 'AUDIO_VIDEO_SEPARATE',
      title: 'Аудио и видео приходят отдельно',
      detail: 'Для цельного файла дорожки нужно собрать вместе.',
      action: 'Выберите дорожку. Если контейнер собрать нельзя, расширение сохранит дорожки отдельно и объяснит почему.',
    });
  }

  if (session.hookLate) {
    items.push({
      code: 'HOOK_ATTACHED_TOO_LATE',
      title: 'Наблюдение включилось после загрузки',
      detail: 'Часть запросов могла уйти до подключения перехватчиков. Уже видимые элементы и resource timing всё равно проверяются.',
      action: 'Нажмите «Перезагрузить с мониторингом», затем запустите воспроизведение.',
    });
  }

  if (visible.length === 0 && hiddenSegments.length > 0) {
    items.push({
      code: 'WAITING_FOR_PLAYBACK',
      title: 'Видеть сегменты, но не сам ролик',
      detail: `Скрыто сегментов: ${hiddenSegments.length}. Отдельный .ts или .m4s не считается видеороликом, пока нет манифеста.`,
      action: 'Запустите воспроизведение или перезагрузите страницу с мониторингом, чтобы поймать m3u8 или mpd.',
    });
  } else if (session.topScanned && visible.length === 0 && session.hasEmptyMediaElement && session.inaccessibleFrames.length === 0) {
    items.push({
      code: 'WAITING_FOR_PLAYBACK',
      title: 'Плеер ещё без адреса',
      detail: 'На странице есть видеоэлемент, но у него нет src или currentSrc.',
      action: 'Нажмите воспроизведение на странице. Сканер повторит проверку после loadedmetadata и play.',
    });
  }

  if (
    session.topScanned &&
    visible.length === 0 &&
    session.inaccessibleFrames.length === 0 &&
    session.permissionGaps.length === 0 &&
    hiddenSegments.length === 0
  ) {
    items.push({
      code: 'NO_MEDIA_DOM',
      title: 'В DOM нет медиаисточника',
      detail: 'Не найдены video, audio, source, ссылка на файл, Open Graph или JSON-LD VideoObject.',
      action: 'Если ролик появляется после старта плеера, запустите его. Если он во фрейме другого сайта, разрешите доступ к этому домену.',
    });
  }

  const siteImport = visible.find((candidate) => candidate.sourceType === 'page');
  if (siteImport) {
    items.push({
      code: 'SITE_IMPORT_AVAILABLE',
      title: 'Ролик с площадки: нужен локальный helper',
      detail: `${siteImport.importSite === 'vk' ? 'VK Видео' : 'YouTube'} не отдаёт готовый файл: плеер собирает его из фрагментов. Расширение само такой ролик не скачает.`,
      action: 'Нажмите «Проверить helper и качества» на карточке. Если helper не отвечает, запустите node dist/helper/uvd-companion.mjs.',
    });
  }

  const unique = new Map<string, DiagnosticItem>();
  for (const item of items) unique.set(`${item.code}:${item.subject ?? ''}`, item);
  return [...unique.values()].sort((a, b) => ORDER.indexOf(a.code) - ORDER.indexOf(b.code));
}
