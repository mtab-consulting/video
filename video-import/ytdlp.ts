import type { ImportRequest, ImportResult, VideoImportAdapter } from './types';

/**
 * Код yt-dlp распространяется под Unlicense: коммерческое использование
 * самого исходника лицензия допускает. Запуск извлечения с YouTube этим
 * файлом не выполняется.
 *
 * FFmpeg для будущей склейки дорожек допустим только в сборке LGPL,
 * без GPL-библиотек вроде libx264. Готовую GPL-сборку сюда не подключать.
 */
export const ytdlpLicense = {
  project: 'yt-dlp',
  license: 'Unlicense',
  ffmpeg: 'LGPL-only',
} as const;

export const ytdlpEnableBlockers = [
  'Условия YouTube запрещают скачивание иначе, чем их кнопкой, и автоматический доступ мимо публичных интерфейсов. Исключение «если разрешает закон» не проверено юристом для извлекателя в платном редакторе.',
  'Не установлено, является ли вычисление параметров sig и n техническим средством защиты по статье 1299 ГК РФ и по нормам стран продажи. Письмо EFF от 17 ноября 2020 описывает позицию по 17 USC § 1201, это не решение суда.',
  'Не проверено, пропустят ли Chrome Web Store и Firefox AMO продукт, в котором извлекатель YouTube можно включить.',
  'Перед любой склейкой дорожек нужна сверка, что ffmpeg собран как LGPL и не связан с GPL-библиотеками.',
  'Чужие cookie, сессия, PO token, лицензия Widevine, EME и адрес EXT-X-KEY в этот адаптер не входят даже после проверки.',
] as const;

function isYoutubeUrl(source: string): boolean {
  try {
    const url = new URL(source);
    const host = url.hostname;
    return host === 'youtu.be' || /(^|\.)youtube\.com$/.test(host) || /(^|\.)youtube-nocookie\.com$/.test(host);
  } catch {
    return false;
  }
}

export const ytdlpAdapter: VideoImportAdapter = {
  id: 'yt-dlp',
  label: 'yt-dlp (эксперимент, выключен)',
  shipped: false,
  canHandle: isYoutubeUrl,
  importMedia(request: ImportRequest): Promise<ImportResult> {
    if (!this.canHandle(request.source)) {
      return Promise.resolve({
        status: 'rejected',
        adapterId: this.id,
        reason: 'Экспериментальный адаптер принимает только адрес YouTube и сейчас не запускается.',
      });
    }
    return Promise.resolve({
      status: 'needs-legal-review',
      adapterId: this.id,
      blockers: ytdlpEnableBlockers,
    });
  },
};
