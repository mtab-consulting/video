/**
 * Площадочный импорт (YouTube, VK) через локальный companion helper.
 *
 * Здесь только чистая логика без API браузера: распознавание ссылок, разбор
 * ответов helper'а, выбор качества, разбор прогресса и словарь ошибок.
 * Файл импортируют и попап расширения, и helper, поэтому никаких зависимостей
 * от `webextension-polyfill` и `node:*` тут быть не должно.
 */

export type ImportSite = 'youtube' | 'vk';

export type DetectedImport = {
  site: ImportSite;
  /** Идентификатор ролика: 11 символов у YouTube, `-123_456` у VK. */
  id: string;
  canonicalUrl: string;
  label: string;
};

const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;
const VK_ID = /^-?\d+_\d+$/;
const VK_HOST = /(^|\.)(vk\.(com|ru)|vkvideo\.ru|userapi\.com)$/i;

export function detectSiteImport(raw: string | undefined | null): DetectedImport | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const host = url.hostname.toLowerCase();
  // Нормализуем `..` до проверки: иначе `/video-1_2/../../x` превратился бы
  // в путь, начинающийся с чужого каталога.
  const path = new URL(url.href).pathname.replace(/\/+$/, '');

  if (host === 'youtu.be') {
    const id = path.slice(1).split('/')[0] ?? '';
    return youtubeResult(id);
  }
  if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtube-nocookie.com' || host.endsWith('.youtube-nocookie.com')) {
    const watch = url.searchParams.get('v');
    if (watch && (path === '/watch' || path === '/watch_popup')) return youtubeResult(watch);
    const match = /^\/(?:shorts|embed|live|v|e)\/([^/]+)/.exec(path);
    if (match?.[1]) return youtubeResult(match[1]);
    return null;
  }
  if (VK_HOST.test(host)) return vkResult(url, path);
  return null;
}

function youtubeResult(rawId: string): DetectedImport | null {
  const id = rawId.trim();
  if (!YOUTUBE_ID.test(id)) return null;
  return { site: 'youtube', id, canonicalUrl: `https://www.youtube.com/watch?v=${id}`, label: 'YouTube' };
}

function vkResult(url: URL, path: string): DetectedImport | null {
  const videoExt = /^\/video_ext\.php$/.test(path);
  if (videoExt) {
    const oid = url.searchParams.get('oid');
    const id = url.searchParams.get('id');
    const normalized = normalizeVk(`${oid}_${id}`, url.searchParams.has('oid'));
    if (normalized) return vkImport(normalized);
    return null;
  }
  const match = /^\/(?:video|clip|video_ext)(-?\d+)_(\d+)(?:_([0-9a-f]+))?/i.exec(path);
  if (match?.[1] && match[2]) {
    const normalized = normalizeVk(`${match[1]}_${match[2]}`, true);
    if (normalized) return vkImport(normalized);
  }
  return null;
}

function normalizeVk(raw: string, signed: boolean): string | null {
  if (!/^-?\d+_\d+$/.test(raw)) return null;
  const [oidText, idText] = raw.split('_');
  const oid = Number(oidText);
  if (!Number.isFinite(oid) || oid === 0) return null;
  if (!/^\d+$/.test(idText ?? '')) return null;
  const owner = signed ? oid : Math.abs(oid);
  return `${owner}_${idText}`;
}

function vkImport(id: string): DetectedImport {
  return { site: 'vk', id, canonicalUrl: `https://vk.com/video${id}`, label: 'VK Видео' };
}

/** Проверяет, что helper вернул именно свой идентификатор ролика. */
export function matchesDetectedSite(detected: DetectedImport, value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const record = value as { site?: unknown; id?: unknown };
  return record.site === detected.site && record.id === detected.id;
}

export function isSiteId(value: unknown): boolean {
  return typeof value === 'string' && (YOUTUBE_ID.test(value) || VK_ID.test(value));
}

/* ------------------------------------------------------------------ */
/* Протокол helper'а                                                   */
/* ------------------------------------------------------------------ */

export const COMPANION_DEFAULT_URL = 'http://127.0.0.1:8791';
export const COMPANION_PROTOCOL_VERSION = 1;

export type SiteImportSettings = {
  /** Главный выключатель. По умолчанию выключен: функция требует явного согласия. */
  enabled: boolean;
  /** Адрес локального helper'а. Только loopback. */
  companionUrl: string;
  /** Необязательный общий секрет helper'а. */
  companionToken: string;
};

export const DEFAULT_SITE_IMPORT: SiteImportSettings = {
  enabled: false,
  companionUrl: COMPANION_DEFAULT_URL,
  companionToken: '',
};

export const COMPANION_PERMISSIONS = ['http://127.0.0.1/*', 'http://localhost/*'] as const;

const LOOPBACK = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):(\d{2,5})$/i;

/**
 * Пускает только loopback. Helper не может жить в интернете, иначе адрес стал
 * бы каналом утечки: расширение туда ничего не отправляет, но и принимать
 * удалённый адрес не должно.
 */
export function normalizeCompanionUrl(raw: string | undefined): string | null {
  const value = (raw ?? '').trim().replace(/\/+$/, '');
  if (!value) return null;
  const match = LOOPBACK.exec(value);
  if (!match) return null;
  const port = Number(match[2]);
  if (!Number.isFinite(port) || port < 1 || port > 65535) return null;
  return value;
}

/** Приводит произвольный объект из storage к валидным настройкам. */
export function normalizeSiteImportSettings(value: unknown): SiteImportSettings {
  if (!value || typeof value !== 'object') return { ...DEFAULT_SITE_IMPORT };
  const record = value as Partial<SiteImportSettings>;
  return {
    enabled: record.enabled === true,
    companionUrl: normalizeCompanionUrl(record.companionUrl) ?? DEFAULT_SITE_IMPORT.companionUrl,
    companionToken: typeof record.companionToken === 'string' ? record.companionToken.slice(0, 200) : '',
  };
}

export type CompanionHealth = {
  ok: true;
  version: string;
  protocolVersion: number;
  ytdlp: { ok: boolean; version?: string; path?: string; error?: string };
  ffmpeg: { ok: boolean; path?: string };
};

export type CompanionFormatKind = 'muxed' | 'video' | 'audio';

export type CompanionFormat = {
  id: string;
  kind: CompanionFormatKind;
  ext: string;
  height?: number;
  fps?: number;
  tbr?: number;
  filesize?: number;
  vcodec?: string;
  acodec?: string;
  note?: string;
};

export type CompanionProbe = {
  title?: string;
  durationSec?: number;
  uploader?: string;
  live?: boolean;
  formats: CompanionFormat[];
  /** Заполнено, если yt-dlp отказал: причина важнее списка качеств. */
  error?: CompanionError;
};

export type CompanionErrorCode =
  | 'login-required'
  | 'age-restricted'
  | 'members-only'
  | 'private'
  | 'deleted'
  | 'geo-blocked'
  | 'drm'
  | 'rate-limited'
  | 'forbidden'
  | 'not-found'
  | 'unsupported-site'
  | 'live-unsupported'
  | 'ytdlp-missing'
  | 'ffmpeg-missing'
  | 'helper-unreachable'
  | 'helper-version'
  | 'helper-refused'
  | 'cancelled'
  | 'unknown';

export type CompanionError = {
  code: CompanionErrorCode;
  /** Сырой текст от yt-dlp или helper'а. В UI показывается в «Подробнее». */
  detail?: string;
};

export type RemoteJobState = 'queued' | 'running' | 'postprocessing' | 'done' | 'error' | 'cancelled';

export type RemoteProgress = {
  phase: 'download' | 'postprocess';
  downloadedBytes?: number;
  totalBytes?: number;
  percent?: number;
  speed?: number;
  eta?: number;
};

export type RemoteJob = {
  id: string;
  state: RemoteJobState;
  site?: ImportSite;
  title?: string;
  filename?: string;
  ext?: string;
  size?: number;
  progress?: RemoteProgress;
  error?: CompanionError;
  /** Ссылка на файл на helper'е; выдаётся только в состоянии `done`. */
  fileUrl?: string;
};

export function describeCompanionError(error: CompanionError | undefined): { title: string; message: string; action: string } {
  const code = error?.code ?? 'unknown';
  switch (code) {
    case 'login-required':
      return {
        title: 'Сайт требует вход',
        message: 'Ролик отдаётся только авторизованному зрителю. Расширение не подставляет cookie и не входит за вас.',
        action: 'Откройте ролик в браузере под своей учётной записью. Скачать его через helper без входа нельзя.',
      };
    case 'age-restricted':
      return {
        title: 'Возрастное ограничение',
        message: 'Сайт требует подтвердить возраст. Это тоже вход в аккаунт.',
        action: 'Без авторизации ролик недоступен. Cookie браузера расширение не читает.',
      };
    case 'members-only':
      return {
        title: 'Платный или закрытый доступ',
        message: 'Ролик доступен только участникам канала или подписчикам.',
        action: 'Нужна подписка. Helper не обходит платный доступ.',
      };
    case 'private':
      return {
        title: 'Приватный ролик',
        message: 'Ролик скрыт настройками приватности.',
        action: 'Проверьте, что ссылка открывается в браузере в режиме инкогнито. Если нет — доступа нет ни у кого, кроме владельца.',
      };
    case 'deleted':
      return {
        title: 'Ролик удалён',
        message: 'Сайт сообщает, что видео удалено или ещё не опубликовано.',
        action: 'Проверьте ссылку. Если ролик открывается в браузере, обновите yt-dlp в helper\'е.',
      };
    case 'geo-blocked':
      return {
        title: 'Географическая блокировка',
        message: 'Сайт не отдаёт этот ролик из вашего региона.',
        action: 'Обход геоблокировки не выполняется. Попробуйте ролик, доступный в вашей стране.',
      };
    case 'drm':
      return {
        title: 'DRM-защита',
        message: 'Поток защищён DRM. Расширение и helper не извлекают ключи и не расшифровывают поток.',
        action: 'Скачивание невозможно. Это ограничение источника, а не сбой.',
      };
    case 'rate-limited':
      return {
        title: 'Сайт ограничил частоту запросов',
        message: 'Сервер попросил подождать: слишком много обращений с этого адреса.',
        action: 'Подождите несколько минут и повторите. Массовое скачивание не поддерживается.',
      };
    case 'forbidden':
      return {
        title: 'Сервер отклонил запрос',
        message: 'Сайт ответил отказом доступа (HTTP 403).',
        action: 'Повторите позже. Если ролик открывается в браузере, обновите yt-dlp: сайт мог сменить схему запросов.',
      };
    case 'not-found':
      return {
        title: 'Ролик не найден',
        message: 'Сайт ответил, что по этой ссылке ничего нет (HTTP 404).',
        action: 'Проверьте адрес. Ссылка могла устареть или быть скопирована с ошибкой.',
      };
    case 'unsupported-site':
      return {
        title: 'Сайт не поддерживается',
        message: 'yt-dlp не знает этот адрес или не умеет извлекать из него ролик.',
        action: 'Поддерживаются YouTube и VK Видео. Для остальных сайтов работает обычный детект прямых файлов и HLS.',
      };
    case 'live-unsupported':
      return {
        title: 'Прямой эфир площадки',
        message: 'Запись эфира через helper не поддерживается.',
        action: 'Для HLS-эфира с обычной страницы используйте кнопку «Записать» в карточке потока.',
      };
    case 'ytdlp-missing':
      return {
        title: 'yt-dlp не найден',
        message: 'Helper запустился, но не нашёл исполняемый файл yt-dlp.',
        action: 'Установите yt-dlp: `pip install -U yt-dlp` или положите бинарник в PATH, затем перезапустите helper.',
      };
    case 'ffmpeg-missing':
      return {
        title: 'ffmpeg не найден',
        message: 'Выбранное качество требует склейки видео и звука, а ffmpeg в системе нет.',
        action: 'Установите ffmpeg или выберите качество с готовым MP4 (обычно до 720p).',
      };
    case 'helper-unreachable':
      return {
        title: 'Helper не отвечает',
        message: 'Локальный помощник не запущен или слушает другой адрес.',
        action: 'Запустите `node dist/helper/uvd-companion.mjs` и нажмите «Проверить снова». Адрес helper\'а задаётся в настройках.',
      };
    case 'helper-version':
      return {
        title: 'Версия helper\'а не подходит',
        message: 'Протокол helper\'а новее или старее, чем ждёт расширение.',
        action: 'Обновите helper из той же сборки, что и расширение.',
      };
    case 'helper-refused':
      return {
        title: 'Helper отклонил запрос',
        message: 'Помощник отказался принимать команду с этого источника.',
        action: 'Перезапустите helper и повторите. Если задан UVD_COMPANION_TOKEN, он должен совпадать с настройкой расширения.',
      };
    case 'cancelled':
      return { title: 'Скачивание отменено', message: 'Задача остановлена.', action: 'Запустите скачивание снова, если файл нужен.' };
    default:
      return {
        title: 'Скачивание не удалось',
        message: error?.detail?.trim() || 'Helper вернул ошибку без описания.',
        action: 'Откройте «Подробнее»: там сырой ответ. Чаще всего помогает обновление yt-dlp.',
      };
  }
}

/**
 * Разбирает stderr/stdout yt-dlp в машинный код ошибки. Сообщения yt-dlp
 * меняются между версиями, поэтому проверяем несколько характерных фраз.
 */
export function classifyYtdlpError(raw: string): CompanionError {
  const text = raw || '';
  const lower = text.toLowerCase();
  const detail = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !/^\[download\]\s+\d/.test(line))
    .slice(-6)
    .join('\n')
    .slice(0, 1500);

  if (/command not found|no such file or directory.*yt-dlp|yt-dlp.*not found|\[errno 2\]/.test(lower)) {
    return { code: 'ytdlp-missing', detail };
  }
  if (/ffmpeg (is )?not (found|installed)|ffprobe not found|postprocessing: ffmpeg/.test(lower)) {
    return { code: 'ffmpeg-missing', detail };
  }
  if (/sign in to confirm your age|age-restricted|age restricted|confirm your age/.test(lower)) {
    return { code: 'age-restricted', detail };
  }
  if (/sign in to confirm you.?re not a bot|use --cookies|login_required|login required|this video requires login|requires authentication|only available to signed-in/.test(lower)) {
    return { code: 'login-required', detail };
  }
  if (/members-only|members only|join this channel|channel.?s members|paid|premium|subscription/.test(lower)) {
    return { code: 'members-only', detail };
  }
  if (/private video|this video is private|video is private/.test(lower)) {
    return { code: 'private', detail };
  }
  if (/has been deleted|no longer available|video unavailable|this video is unavailable|removed by the uploader|does not exist/.test(lower)) {
    return { code: 'deleted', detail };
  }
  if (/not available in your country|geo.?restrict|geo restriction|blocked it in your country|not available from your location|available in your country|in your country by the uploader/.test(lower)) {
    return { code: 'geo-blocked', detail };
  }
  if (/drm|widevine|playready|fairplay|encrypted media/.test(lower)) {
    return { code: 'drm', detail };
  }
  if (/http error 429|too many requests|rate.?limit/.test(lower)) {
    return { code: 'rate-limited', detail };
  }
  if (/http error 403|forbidden/.test(lower)) {
    return { code: 'forbidden', detail };
  }
  if (/http error 404|not found/.test(lower)) {
    return { code: 'not-found', detail };
  }
  if (/is_live|live event will begin|premieres in|this live event/.test(lower)) {
    return { code: 'live-unsupported', detail };
  }
  if (/unsupported url|no suitable extractor|is not a valid url/.test(lower)) {
    return { code: 'unsupported-site', detail };
  }
  return { code: 'unknown', detail: detail || 'yt-dlp вернул ошибку без текста.' };
}

/* ------------------------------------------------------------------ */
/* Форматы и качество                                                  */
/* ------------------------------------------------------------------ */

export type QualityChoice =
  | { kind: 'video'; maxHeight: number; container: 'mp4' | 'webm'; label: string }
  | { kind: 'audio'; format: 'm4a' | 'mp3'; label: string };

const VIDEO_EXT = new Set(['mp4', 'webm', 'mkv', 'flv', '3gp', 'mov']);

export function normalizeFormat(value: unknown): CompanionFormat | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const id = typeof record.id === 'string' || typeof record.id === 'number' ? String(record.id) : '';
  if (!id || id.length > 80) return null;
  const ext = typeof record.ext === 'string' ? record.ext.toLowerCase().slice(0, 8) : '';
  const vcodec = typeof record.vcodec === 'string' ? record.vcodec.slice(0, 32) : undefined;
  const acodec = typeof record.acodec === 'string' ? record.acodec.slice(0, 32) : undefined;
  const height = positiveInt(record.height);
  const hasVideo = Boolean((vcodec && vcodec !== 'none') || height);
  const hasAudio = Boolean(acodec && acodec !== 'none');
  const codecsUnknown = !vcodec && !acodec;
  let kind: CompanionFormatKind;
  if (hasVideo && hasAudio) kind = 'muxed';
  else if (hasVideo) {
    // VK и часть других сайтов не сообщают кодеки у прогрессивных MP4.
    // Такой формат без высоты не бывает, значит это готовый файл со звуком.
    kind = codecsUnknown && height && PROGRESSIVE_EXT.has(ext) ? 'muxed' : 'video';
  } else if (hasAudio) kind = 'audio';
  else return null;
  const format: CompanionFormat = { id, kind, ext: ext || 'mp4' };
  if (height) format.height = height;
  const fps = positiveNumber(record.fps);
  if (fps) format.fps = Math.round(fps);
  const tbr = positiveNumber(record.tbr);
  if (tbr) format.tbr = Math.round(tbr);
  const filesize = positiveInt(record.filesize) ?? positiveInt(record.filesizeApprox) ?? positiveInt(record.filesize_approx);
  if (filesize) format.filesize = filesize;
  if (vcodec) format.vcodec = vcodec;
  if (acodec) format.acodec = acodec;
  if (typeof record.note === 'string') format.note = record.note.slice(0, 60);
  return format;
}

const PROGRESSIVE_EXT = new Set(['mp4', 'webm', 'mkv', 'mov', 'flv', '3gp']);

/**
 * Качества для UI. Берём уникальные высоты, у каждой — готовый muxed-вариант,
 * если он есть, иначе adaptive (helper склеит дорожки через ffmpeg).
 */
export function qualityChoices(formats: CompanionFormat[]): QualityChoice[] {
  const heights = new Set<number>();
  for (const format of formats) {
    if (format.kind === 'video' || format.kind === 'muxed') {
      if (format.height && VIDEO_EXT.has(format.ext)) heights.add(format.height);
    }
  }
  const choices: QualityChoice[] = [...heights]
    .sort((left, right) => right - left)
    .map((height) => ({
      kind: 'video' as const,
      maxHeight: height,
      container: containerFor(formats, height),
      label: `${height}p`,
    }));
  if (formats.some((format) => format.kind === 'audio' || format.kind === 'muxed')) {
    choices.push({ kind: 'audio', format: 'm4a', label: 'Только звук, M4A' });
  }
  return choices;
}

function containerFor(formats: CompanionFormat[], height: number): 'mp4' | 'webm' {
  const atHeight = formats.filter((format) => (format.kind === 'video' || format.kind === 'muxed') && format.height === height);
  if (atHeight.some((format) => format.ext === 'mp4')) return 'mp4';
  if (atHeight.some((format) => format.ext === 'webm')) return 'webm';
  return 'mp4';
}

export function defaultChoice(choices: QualityChoice[]): QualityChoice | undefined {
  const video = choices.find((choice): choice is Extract<QualityChoice, { kind: 'video' }> => choice.kind === 'video' && choice.maxHeight <= 1080);
  return video ?? choices[0];
}

export function choiceToken(choice: QualityChoice): string {
  return choice.kind === 'video' ? `v:${choice.maxHeight}:${choice.container}` : `a:${choice.format}`;
}

export function parseChoiceToken(token: string): QualityChoice | null {
  const value = (token ?? '').trim();
  const video = /^v:(\d{2,4}):(mp4|webm)$/.exec(value);
  if (video) {
    const maxHeight = Number(video[1]);
    if (!Number.isFinite(maxHeight) || maxHeight < 16 || maxHeight > 4320) return null;
    const container = video[2] as 'mp4' | 'webm';
    return { kind: 'video', maxHeight, container, label: `${maxHeight}p` };
  }
  const audio = /^a:(m4a|mp3)$/.exec(value);
  if (audio) return { kind: 'audio', format: audio[1] as 'm4a' | 'mp3', label: 'Только звук' };
  return null;
}

/* ------------------------------------------------------------------ */
/* Прогресс и имена файлов                                             */
/* ------------------------------------------------------------------ */

/**
 * Строка прогресса yt-dlp, собранная шаблоном helper'а:
 * `UVD_PROGRESS <status> <downloaded> <total> <estimate> <speed> <eta>`.
 */
export function parseProgressLine(line: string): RemoteProgress | null {
  const match = /^UVD_PROGRESS\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)/.exec(line.trim());
  if (!match) return null;
  const [, status, downloaded, total, estimate, speed, eta] = match;
  const phase = status === 'finished' || status === 'postprocessing' ? 'postprocess' : 'download';
  const bytes = numeric(downloaded);
  const totalBytes = numeric(total) ?? numeric(estimate);
  const progress: RemoteProgress = { phase };
  if (bytes != null && bytes >= 0) progress.downloadedBytes = bytes;
  if (totalBytes != null && totalBytes > 0) progress.totalBytes = totalBytes;
  if (progress.downloadedBytes != null && progress.totalBytes) {
    progress.percent = Math.max(0, Math.min(100, Math.round((progress.downloadedBytes / progress.totalBytes) * 100)));
  }
  const speedValue = numeric(speed);
  if (speedValue != null && speedValue > 0) progress.speed = speedValue;
  const etaValue = numeric(eta);
  if (etaValue != null && etaValue >= 0) progress.eta = Math.round(etaValue);
  return progress;
}

export function parsePostprocessLine(line: string): RemoteProgress | null {
  const match = /^UVD_POST\s+(\S+)/.exec(line.trim());
  if (!match) return null;
  return { phase: 'postprocess', percent: match[1] === 'finished' ? 100 : undefined };
}

function numeric(value: string): number | undefined {
  if (!value || value === 'NA' || value === 'None' || value === 'null') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

const TITLE_CLEAN = /[\u0000-\u001f<>:"/\\|?*]+/g;

export function siteFilename(title: string | undefined, site: ImportSite, id: string, ext = 'mp4'): string {
  const cleanExt = /^[a-z0-9]{2,5}$/i.test(ext) ? ext.toLowerCase() : 'mp4';
  const base = (title || '').replace(TITLE_CLEAN, ' ').replace(/\s+/g, ' ').trim().slice(0, 90);
  const fallback = site === 'youtube' ? `youtube-${id}` : `vk-${id}`;
  const name = base || fallback;
  return `${name}.${cleanExt}`;
}

export function estimateFromFormats(formats: CompanionFormat[], height?: number): number | undefined {
  const videos = formats.filter((format) => format.kind !== 'audio' && format.filesize && (height ? format.height === height : true));
  const audio = formats
    .filter((format) => format.kind === 'audio' && format.filesize)
    .sort((left, right) => (right.filesize ?? 0) - (left.filesize ?? 0))[0];
  const muxed = videos.filter((format) => format.kind === 'muxed').sort((left, right) => (right.filesize ?? 0) - (left.filesize ?? 0))[0];
  if (muxed) return muxed.filesize;
  if (videos.length === 0) return undefined;
  const video = videos.sort((left, right) => (left.height ?? 0) - (right.height ?? 0)).find((format) => !height || format.height === height);
  if (!video) return undefined;
  return (video.filesize ?? 0) + (audio?.filesize ?? 0) || undefined;
}

/* ------------------------------------------------------------------ */
/* Валидация ответа helper'а                                           */
/* ------------------------------------------------------------------ */

const ERROR_CODES = new Set<CompanionErrorCode>([
  'login-required', 'age-restricted', 'members-only', 'private', 'deleted', 'geo-blocked', 'drm',
  'rate-limited', 'forbidden', 'not-found', 'unsupported-site', 'live-unsupported', 'ytdlp-missing',
  'ffmpeg-missing', 'helper-unreachable', 'helper-version', 'helper-refused', 'cancelled', 'unknown',
]);

const JOB_STATES = new Set<RemoteJobState>(['queued', 'running', 'postprocessing', 'done', 'error', 'cancelled']);

export function parseCompanionError(value: unknown): CompanionError | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as { code?: unknown; detail?: unknown };
  if (typeof record.code !== 'string' || !ERROR_CODES.has(record.code as CompanionErrorCode)) return undefined;
  const error: CompanionError = { code: record.code as CompanionErrorCode };
  if (typeof record.detail === 'string') error.detail = record.detail.slice(0, 2000);
  return error;
}

export function parseProgress(value: unknown): RemoteProgress | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const progress: RemoteProgress = { phase: record.phase === 'postprocess' ? 'postprocess' : 'download' };
  const downloaded = positiveOrZero(record.downloadedBytes);
  if (downloaded != null) progress.downloadedBytes = downloaded;
  const total = positiveInt(record.totalBytes);
  if (total) progress.totalBytes = total;
  const percent = positiveOrZero(record.percent);
  if (percent != null) progress.percent = Math.min(100, Math.round(percent));
  const speed = positiveInt(record.speed);
  if (speed) progress.speed = speed;
  const eta = positiveOrZero(record.eta);
  if (eta != null) progress.eta = Math.round(eta);
  return progress;
}

export function parseRemoteJob(value: unknown): RemoteJob | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== 'string' || !JOB_STATES.has(record.state as RemoteJobState)) return null;
  const job: RemoteJob = { id: record.id.slice(0, 80), state: record.state as RemoteJobState };
  if (record.site === 'youtube' || record.site === 'vk') job.site = record.site;
  if (typeof record.title === 'string') job.title = record.title.slice(0, 300);
  if (typeof record.filename === 'string') job.filename = record.filename.slice(0, 200);
  if (typeof record.ext === 'string') job.ext = record.ext.slice(0, 8);
  const size = positiveInt(record.size);
  if (size) job.size = size;
  const progress = parseProgress(record.progress);
  if (progress) job.progress = progress;
  const error = parseCompanionError(record.error);
  if (error) job.error = error;
  if (typeof record.fileUrl === 'string' && /^\/v1\/jobs\/[A-Za-z0-9_-]{1,80}\/file$/.test(record.fileUrl)) {
    job.fileUrl = record.fileUrl;
  }
  return job;
}

export function parseHealth(value: unknown): CompanionHealth | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (record.ok !== true) return null;
  const ytdlp = record.ytdlp && typeof record.ytdlp === 'object' ? record.ytdlp as Record<string, unknown> : {};
  const ffmpeg = record.ffmpeg && typeof record.ffmpeg === 'object' ? record.ffmpeg as Record<string, unknown> : {};
  return {
    ok: true,
    version: typeof record.version === 'string' ? record.version : '0',
    protocolVersion: typeof record.protocolVersion === 'number' ? record.protocolVersion : 0,
    ytdlp: {
      ok: ytdlp.ok === true,
      version: typeof ytdlp.version === 'string' ? ytdlp.version : undefined,
      path: typeof ytdlp.path === 'string' ? ytdlp.path : undefined,
      error: typeof ytdlp.error === 'string' ? ytdlp.error.slice(0, 300) : undefined,
    },
    ffmpeg: { ok: ffmpeg.ok === true, path: typeof ffmpeg.path === 'string' ? ffmpeg.path : undefined },
  };
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function positiveOrZero(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}
