/**
 * Общая модель записи потока: пределы, длительность, тексты ошибок.
 * Модуль чистый, чтобы лимиты и расчёты проверялись юнит-тестами
 * без браузера и без сервис-воркера.
 */

export type RecordMode = 'tab' | 'hls';

export type TapePhase = 'starting' | 'recording' | 'paused' | 'finalizing' | 'saved' | 'failed';

export type RecordingErrorCode =
  | 'denied'
  | 'not-invoked'
  | 'unsupported'
  | 'protected'
  | 'restricted-url'
  | 'cross-origin'
  | 'too-long'
  | 'too-large'
  | 'out-of-memory'
  | 'auth'
  | 'no-media'
  | 'network'
  | 'internal';

export type RecordingFailure = {
  code: RecordingErrorCode;
  message: string;
  action: string;
};

export type TapeState = {
  id: string;
  mode: RecordMode;
  tabId: number;
  tabTitle: string;
  pageUrl: string;
  phase: TapePhase;
  createdAt: number;
  startedAt: number;
  pausedAt?: number;
  activeMs: number;
  bytes: number;
  chunks: number;
  segments: number;
  mimeType?: string;
  filename?: string;
  savedPath?: string;
  /** Задача скачивания, с которой связана запись (для карточки в popup). */
  taskId?: string;
  downloadId?: number;
  limit?: 'time' | 'size';
  error?: RecordingFailure;
  notice?: string;
  hostId?: string;
};

export const RECORDING_LIMITS = {
  tabMaxSeconds: 4 * 60 * 60,
  hlsMaxSeconds: 6 * 60 * 60,
  tabMaxBytes: 2 * 1024 * 1024 * 1024,
  hlsMaxBytes: 8 * 1024 * 1024 * 1024,
  memoryMaxBytes: 512 * 1024 * 1024,
  warnSecondsBefore: 5 * 60,
  warnBytesBefore: 100 * 1024 * 1024,
} as const;

export const RECORDING_ERRORS: Record<RecordingErrorCode, RecordingFailure> = {
  denied: {
    code: 'denied',
    message: 'Браузер не дал доступ к захвату вкладки: разрешение отменено или запрещено политикой.',
    action: 'Нажмите «Записать вкладку» ещё раз и подтвердите захват. Если браузер показывает запрос выбора поверхности, выберите именно эту вкладку и включите звук.',
  },
  'not-invoked': {
    code: 'not-invoked',
    message: 'Chrome разрешает захват вкладки только после вызова расширения на этой вкладке.',
    action: 'Закройте панель, нажмите значок расширения на панели браузера и сразу повторите запись.',
  },
  unsupported: {
    code: 'unsupported',
    message: 'В этом браузере нет ни tabCapture, ни записи экрана.',
    action: 'Запишите поток как HLS, если манифест найден, либо обновите браузер.',
  },
  protected: {
    code: 'protected',
    message: 'Страница отдаёт видео через EME/DRM. Захват вкладки даст чёрный кадр.',
    action: 'Запись защищённого потока не выполняется: расширение не обходит DRM и не работает с ключами Widevine/PlayReady/FairPlay.',
  },
  'restricted-url': {
    code: 'restricted-url',
    message: 'Эту страницу браузер не разрешает захватывать.',
    action: 'Откройте обычную http(s)-страницу с видео: служебные страницы браузера, магазин расширений и новые вкладки не захватываются.',
  },
  'cross-origin': {
    code: 'cross-origin',
    message: 'Запись идёт, но кадр пустой: видео приходит из iframe другого сайта, а доступа к нему нет.',
    action: 'Разрешите доступ к домену плеера и повторите. Захват вкладки не обходит запрет на cross-origin видео.',
  },
  'too-long': {
    code: 'too-long',
    message: 'Достигнут предел длительности записи.',
    action: 'Файл сохранён с тем, что успело записаться. Для более длинной записи запустите новую.',
  },
  'too-large': {
    code: 'too-large',
    message: 'Достигнут предел размера записи.',
    action: 'Файл сохранён с тем, что успело записаться. Освободите место на диске и начните новую запись.',
  },
  'out-of-memory': {
    code: 'out-of-memory',
    message: 'Записи не хватило памяти: браузер не дал поток на диск, а в память больше предела не помещается.',
    action: 'Остановите запись раньше. Файл сохранится только после «Стоп», частичный кусок не пишется на диск.',
  },
  auth: {
    code: 'auth',
    message: 'Сервер закрыл поток авторизацией (HTTP 401/403).',
    action: 'Обновите страницу и войдите в аккаунт. Расширение не вытаскивает cookie и не подставляет токены.',
  },
  'no-media': {
    code: 'no-media',
    message: 'В записи нет ни одного кадра или сегмента.',
    action: 'Запустите воспроизведение на странице и начните запись ещё раз.',
  },
  network: {
    code: 'network',
    message: 'Сеть оборвала загрузку сегментов записи.',
    action: 'Проверьте соединение и начните новую запись с текущего момента.',
  },
  internal: {
    code: 'internal',
    message: 'Запись остановилась из-за внутренней ошибки расширения.',
    action: 'Нажмите «Записать» ещё раз. Если ошибка повторяется, скопируйте диагностический отчёт.',
  },
};

export function recordingFailure(code: RecordingErrorCode, message?: string, action?: string): RecordingFailure {
  const base = RECORDING_ERRORS[code];
  return {
    code,
    message: message || base.message,
    action: action || base.action,
  };
}

export function createTape(input: {
  id: string;
  mode: RecordMode;
  tabId: number;
  tabTitle?: string;
  pageUrl?: string;
  now?: number;
}): TapeState {
  const now = input.now ?? Date.now();
  return {
    id: input.id,
    mode: input.mode,
    tabId: input.tabId,
    tabTitle: input.tabTitle || '',
    pageUrl: input.pageUrl || '',
    phase: 'starting',
    createdAt: now,
    startedAt: now,
    activeMs: 0,
    bytes: 0,
    chunks: 0,
    segments: 0,
  };
}

/** Сколько секунд запись реально активна: пауза не идёт в счёт. */
export function activeMsOf(tape: TapeState, now = Date.now()): number {
  const running = tape.phase === 'recording' || tape.phase === 'starting';
  if (!running || tape.pausedAt != null) return Math.max(0, tape.activeMs);
  return Math.max(0, tape.activeMs + Math.max(0, now - tape.startedAt));
}

export type LimitLevel = 'ok' | 'warning' | 'exceeded';

export type LimitStatus = {
  level: LimitLevel;
  kind?: 'time' | 'size';
  message?: string;
};

export function maxSecondsFor(mode: RecordMode): number {
  return mode === 'hls' ? RECORDING_LIMITS.hlsMaxSeconds : RECORDING_LIMITS.tabMaxSeconds;
}

export function maxBytesFor(mode: RecordMode): number {
  return mode === 'hls' ? RECORDING_LIMITS.hlsMaxBytes : RECORDING_LIMITS.tabMaxBytes;
}

/**
 * Уровень приближения к пределу. Проверяется по обоим пределам сразу:
 * сработавший раньше и определяет причину остановки.
 */
export function limitStatus(tape: TapeState, now = Date.now()): LimitStatus {
  const seconds = activeMsOf(tape, now) / 1000;
  const maxSeconds = maxSecondsFor(tape.mode);
  const maxBytes = maxBytesFor(tape.mode);
  if (seconds >= maxSeconds) {
    return {
      level: 'exceeded',
      kind: 'time',
      message: `Предел длительности записи — ${clockText(maxSeconds * 1000)}. Файл сохраняется с тем, что успело записаться.`,
    };
  }
  if (tape.bytes >= maxBytes) {
    return {
      level: 'exceeded',
      kind: 'size',
      message: `Предел размера записи — ${megabytesText(maxBytes)}. Файл сохраняется с тем, что успело записаться.`,
    };
  }
  if (maxSeconds - seconds <= RECORDING_LIMITS.warnSecondsBefore) {
    return {
      level: 'warning',
      kind: 'time',
      message: `Запись остановится сама через ${clockText(Math.max(0, (maxSeconds - seconds) * 1000))}: предел ${clockText(maxSeconds * 1000)}.`,
    };
  }
  if (maxBytes - tape.bytes <= RECORDING_LIMITS.warnBytesBefore) {
    return {
      level: 'warning',
      kind: 'size',
      message: `До предела размера осталось ${megabytesText(maxBytes - tape.bytes)}.`,
    };
  }
  return { level: 'ok' };
}

/** Причина остановки для HLS-цикла: пока null — пишем дальше. */
export function stopReason(tape: TapeState, now = Date.now()): RecordingFailure | null {
  const status = limitStatus(tape, now);
  if (status.level !== 'exceeded') return null;
  const failure = recordingFailure(status.kind === 'size' ? 'too-large' : 'too-long');
  return { ...failure, message: status.message || failure.message };
}

export function isTapeActive(tape: TapeState): boolean {
  return tape.phase === 'starting' || tape.phase === 'recording' || tape.phase === 'paused' || tape.phase === 'finalizing';
}

export function isTapeRunning(tape: TapeState): boolean {
  return tape.phase === 'starting' || tape.phase === 'recording' || tape.phase === 'paused';
}

export function pauseTape(tape: TapeState, now = Date.now()): TapeState {
  if (tape.phase !== 'recording') return tape;
  return {
    ...tape,
    phase: 'paused',
    activeMs: activeMsOf(tape, now),
    pausedAt: now,
  };
}

export function resumeTape(tape: TapeState, now = Date.now()): TapeState {
  if (tape.phase !== 'paused') return tape;
  return {
    ...tape,
    phase: 'recording',
    startedAt: now,
    pausedAt: undefined,
  };
}

/**
 * Счётчик активного времени с паузой. Пауза не попадает в длительность
 * записи, поэтому и предел длительности считается по нему.
 */
export type ActiveClock = {
  start(now?: number): void;
  pause(now?: number): void;
  resume(now?: number): void;
  activeMs(now?: number): number;
  paused(): boolean;
};

export function createActiveClock(at = Date.now()): ActiveClock {
  let accumulated = 0;
  let startedAt = at;
  let running = true;
  return {
    start(now = Date.now()) {
      startedAt = now;
      running = true;
    },
    pause(now = Date.now()) {
      if (!running) return;
      accumulated += Math.max(0, now - startedAt);
      running = false;
    },
    resume(now = Date.now()) {
      if (running) return;
      startedAt = now;
      running = true;
    },
    activeMs(now = Date.now()) {
      return running ? accumulated + Math.max(0, now - startedAt) : accumulated;
    },
    paused() {
      return !running;
    },
  };
}

export function clockText(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

function megabytesText(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  const rounded = mb >= 100 ? Math.round(mb) : Math.round(mb * 10) / 10;
  return `${String(rounded).replace('.', ',')} МБ`;
}

export function bytesText(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 Б';
  if (bytes < 1024) return `${Math.round(bytes)} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace('.', ',')} КБ`;
  if (bytes < 1024 * 1024 * 1024) return megabytesText(bytes);
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2).replace('.', ',')} ГБ`;
}

export type TapeView = {
  title: string;
  detail: string;
  limit?: string;
  canPause: boolean;
  canStop: boolean;
};

/** Текст для индикатора. Один и тот же в popup, в бейдже и в заголовке иконки. */
export function describeTape(tape: TapeState, now = Date.now()): TapeView {
  const clock = clockText(activeMsOf(tape, now));
  const size = bytesText(tape.bytes);
  const what = tape.mode === 'hls' ? 'HLS-поток' : 'вкладку';
  const title = tape.tabTitle || tape.pageUrl || 'текущая вкладка';
  const status = limitStatus(tape, now);
  const limit = status.level === 'ok' ? undefined : status.message;
  if (tape.phase === 'starting') {
    return {
      title: `Готовим запись: ${what}`,
      detail: 'Запрашиваем поток у браузера. Файл начнёт расти через пару секунд.',
      limit,
      canPause: false,
      canStop: true,
    };
  }
  if (tape.phase === 'paused') {
    return {
      title: `Пауза · ${clock} · ${size}`,
      detail: `Запись ${what} «${title}» приостановлена. В файл попадёт только записанное до паузы и после продолжения.`,
      limit,
      canPause: true,
      canStop: true,
    };
  }
  if (tape.phase === 'recording') {
    const segments = tape.mode === 'hls' ? ` · сегментов ${tape.segments}` : '';
    return {
      title: `Пишем ${what} · ${clock} · ${size}${segments}`,
      detail: `Запись «${title}». Нажмите «Стоп», чтобы сохранить файл${tape.mimeType ? ` ${shortMime(tape.mimeType)}` : ''}.`,
      limit,
      canPause: true,
      canStop: true,
    };
  }
  if (tape.phase === 'finalizing') {
    return {
      title: `Сохраняем файл · ${clock} · ${size}`,
      detail: 'Запись остановлена, браузер дописывает файл на диск. Окно можно закрывать.',
      limit,
      canPause: false,
      canStop: false,
    };
  }
  if (tape.phase === 'saved') {
    return {
      title: `Файл сохранён · ${clock} · ${size}`,
      detail: tape.filename ? `${tape.filename}${tape.notice ? ` · ${tape.notice}` : ''}` : tape.notice || 'Запись сохранена в загрузки браузера.',
      limit,
      canPause: false,
      canStop: false,
    };
  }
  return {
    title: `Запись не удалась · ${clock}`,
    detail: [tape.error?.message, tape.error?.action, tape.notice].filter(Boolean).join(' ') || 'Запись остановилась.',
    limit,
    canPause: false,
    canStop: false,
  };
}

export function shortMime(mime: string): string {
  const lower = mime.toLowerCase();
  if (lower.includes('webm')) return 'WebM';
  if (lower.includes('mp4') || lower.includes('h264')) return 'MP4';
  if (lower.includes('mp2t')) return 'MPEG-TS';
  if (lower.includes('ogg')) return 'Ogg';
  return mime;
}

/** Порядок предпочтений кодеков. Первый поддерживаемый и берём. */
export const MEDIA_RECORDER_MIMES = [
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm;codecs=h264,opus',
  'video/webm',
  'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
  'video/mp4',
] as const;

export function extensionForMime(mime: string): string {
  const lower = mime.toLowerCase();
  if (lower.includes('webm')) return 'webm';
  if (lower.includes('mp4')) return 'mp4';
  if (lower.includes('ogg')) return 'ogv';
  if (lower.includes('mp2t')) return 'ts';
  return 'webm';
}

/** Какие коды отказа браузера значат для пользователя. */
export function failureFromDomError(error: unknown): RecordingFailure {
  const name = error instanceof Error ? error.name : '';
  const text = error instanceof Error ? error.message : String(error || '');
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || /permission|denied by the user|not allowed/i.test(text)) {
    return recordingFailure('denied', text ? `Браузер отклонил захват: ${text}` : undefined);
  }
  if (name === 'NotFoundError' || /no capture source|requested device not found/i.test(text)) {
    return recordingFailure('no-media', text ? `Источник захвата не найден: ${text}` : undefined);
  }
  if (name === 'NotSupportedError' || /not supported/i.test(text)) {
    return recordingFailure('unsupported', text ? `Браузер не поддерживает захват: ${text}` : undefined);
  }
  if (/has not been invoked|not invoked|Extension has not been invoked/i.test(text)) {
    return recordingFailure('not-invoked', text);
  }
  if (name === 'InvalidStateError' || /cannot capture|chrome:\/\/|extension page/i.test(text)) {
    return recordingFailure('restricted-url', text ? `Захват недоступен: ${text}` : undefined);
  }
  if (name === 'SecurityError') {
    return recordingFailure('protected', text ? `Захват заблокирован: ${text}` : undefined);
  }
  if (name === 'QuotaExceededError' || /quota|no space left/i.test(text)) {
    return recordingFailure('too-large', text ? `Место закончилось: ${text}` : undefined);
  }
  if (/out of memory|allocation failed/i.test(text)) {
    return recordingFailure('out-of-memory', text);
  }
  return recordingFailure('internal', text || undefined);
}

/** Проверка «эту страницу вообще можно захватывать». */
export function restrictUrlReason(url: string): RecordingFailure | null {
  if (!url) return null;
  const blocked = /^(chrome|edge|about|moz-extension|chrome-extension|chrome-untrusted|devtools|view-source|moz-safe-about):/i.test(url);
  if (!blocked) return null;
  if (/^(chrome|edge|about)-extension|^moz-extension:/i.test(url)) {
    return recordingFailure('restricted-url', 'Захватывать страницы самого расширения нельзя.');
  }
  return recordingFailure('restricted-url');
}
