export function formatDuration(seconds?: number): string | undefined {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return undefined;
  if (seconds < 1) return 'менее 1 с';
  const total = Math.round(seconds);
  if (total < 60) return `${total} с`;
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

export function formatBytes(bytes?: number): string | undefined {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return undefined;
  const units = [
    { limit: 1024, div: 1, suffix: 'Б', digits: 0 },
    { limit: 1024 ** 2, div: 1024, suffix: 'КБ', digits: 1 },
    { limit: 1024 ** 3, div: 1024 ** 2, suffix: 'МБ', digits: 1 },
    { limit: Number.POSITIVE_INFINITY, div: 1024 ** 3, suffix: 'ГБ', digits: 2 },
  ];
  const unit = units.find((item) => bytes < item.limit) ?? units[units.length - 1];
  const value = (bytes / unit.div).toFixed(unit.digits).replace(/\.0+$/, '').replace('.', ',');
  return `${value} ${unit.suffix}`;
}

export type Rankable = {
  durationSec?: number;
  contentLength?: number;
  confidence: number;
  lastSeenAt: number;
};

const SOURCE_TIER: Record<string, number> = {
  direct: 0,
  hls: 0,
  dash: 0,
  'blob-file': 1,
  'media-source': 1,
};

export function compareVisible(left: Rankable & { sourceType?: string }, right: Rankable & { sourceType?: string }): number {
  const tier = (SOURCE_TIER[left.sourceType ?? ''] ?? 2) - (SOURCE_TIER[right.sourceType ?? ''] ?? 2);
  if (tier !== 0) return tier;
  return compareCandidates(left, right);
}

export function compareCandidates(left: Rankable, right: Rankable): number {
  const durationOrder = compareMeasure(left.durationSec, right.durationSec);
  if (durationOrder !== 0) return durationOrder;
  const sizeOrder = compareMeasure(left.contentLength, right.contentLength);
  if (sizeOrder !== 0) return sizeOrder;
  if (right.confidence !== left.confidence) return right.confidence - left.confidence;
  return right.lastSeenAt - left.lastSeenAt;
}

function compareMeasure(left: number | undefined, right: number | undefined): number {
  const leftKnown = knownMeasure(left);
  const rightKnown = knownMeasure(right);
  if (leftKnown == null && rightKnown == null) return 0;
  if (leftKnown == null) return 1;
  if (rightKnown == null) return -1;
  return rightKnown - leftKnown;
}

function knownMeasure(value: number | undefined): number | undefined {
  return value != null && Number.isFinite(value) && value > 0 ? value : undefined;
}

export type DownloadView = {
  title: string;
  detail: string;
  percent: number | null;
};

export function describeDownload(task: {
  state: string;
  bytesReceived?: number;
  totalBytes?: number;
  segmentDone?: number;
  segmentTotal?: number;
  error?: string;
  action?: string;
}): DownloadView {
  const received = formatBytes(task.bytesReceived);
  const total = formatBytes(task.totalBytes);
  const percent = percentOf(task.bytesReceived, task.totalBytes);
  if (task.state === 'assembling') {
    const done = task.segmentDone;
    const total = task.segmentTotal;
    if (!(total && total > 0)) {
      return {
        title: 'Запись эфира',
        detail: done != null && done > 0
          ? `Записано ${done} сегментов. Нажмите «Стоп», чтобы сохранить файл. Начало передачи, которого уже нет в окне, в него не входит.`
          : 'Ждём сегменты текущего окна. Начало передачи, которого уже нет, в файл не войдёт.',
        percent: null,
      };
    }
    const percent = done != null ? Math.max(0, Math.min(100, Math.round((done / total) * 100))) : null;
    return {
      title: 'Собираем сегменты',
      detail: done != null ? `${done} из ${total} сегментов. Файл появится после склейки.` : 'Скачиваем сегменты по порядку и склеиваем их в один файл.',
      percent,
    };
  }
  if (task.state === 'queued') {
    return {
      title: 'В очереди',
      detail: task.action || 'Ждёт свободного места: одновременно качается не больше файлов, чем задано в настройках. Начнём автоматически.',
      percent: null,
    };
  }
  if (task.state === 'validating') {
    return { title: 'Проверяем источник', detail: 'Сверяем заголовки ответа. Целый файл на этом шаге не скачивается.', percent: null };
  }
  if (task.state === 'remuxing') {
    return {
      title: 'Склеиваем дорожки',
      detail: 'Файл скачан, helper собирает видео и звук в один контейнер. Это последний шаг.',
      percent: received && total && percent != null ? percent : 100,
    };
  }
  if (task.state === 'verifying') {
    return { title: 'Проверяем сохранённый файл', detail: 'Браузер завершил запись. Сверяем, что файл не пустой.', percent: 100 };
  }
  if (task.state === 'paused') {
    return {
      title: 'Пауза',
      detail: received ? `Уже сохранено ${received}${total ? ` из ${total}` : ''}. Продолжить можно в загрузках браузера.` : 'Загрузка на паузе в менеджере загрузок браузера.',
      percent,
    };
  }
  if (task.state === 'retrying') {
    return {
      title: 'Скачиваем ролик целиком',
      detail: received && total && percent != null
        ? `${received} из ${total} · ${percent}%. Запрос идёт отдельно от вкладки.`
        : 'Повторно запрашиваем весь файл, а не фрагмент из кэша плеера.',
      percent,
    };
  }
  if (task.state === 'downloading') {
    if (received && total && percent != null) return { title: 'Скачивание', detail: `${received} из ${total} · ${percent}%`, percent };
    if (received) return { title: 'Скачивание', detail: `${received}. Сервер пока не сообщил полный размер.`, percent: null };
    return { title: 'Скачивание', detail: 'Браузер начал сохранение файла. Размер ещё не поступил.', percent: null };
  }
  if (task.state === 'failed' || task.state === 'cancelled') {
    return { title: 'Скачивание не завершено', detail: [task.error, task.action].filter(Boolean).join(' '), percent: percent };
  }
  return { title: 'Подготовка', detail: 'Ожидаем ответ браузера.', percent: null };
}

function percentOf(received?: number, total?: number): number | null {
  if (received == null || total == null || !Number.isFinite(received) || !Number.isFinite(total) || total <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((received / total) * 100)));
}

export const ORIGIN_LABEL: Record<string, string> = {
  dom: 'DOM',
  metadata: 'metadata',
  'player-config': 'player-config',
  'inline-state': 'inline-state',
  webrequest: 'network',
  'resource-timing': 'resource-timing',
  'fetch-hook': 'fetch hook',
  'xhr-hook': 'xhr hook',
  iframe: 'iframe',
  'site-adapter': 'site-adapter',
  manual: 'manual',
};

export function formatOrigins(origins: string[]): string {
  return origins.map((origin) => ORIGIN_LABEL[origin] ?? origin).join(' + ');
}
