import type { QualityChoice } from '../extension/src/common/site-import';

/**
 * Селектор формата yt-dlp. Сначала готовый muxed-файл (ffmpeg не нужен), потом
 * adaptive со склейкой дорожек. Высота ограничена выбором пользователя.
 */
export function formatSelector(choice: QualityChoice): string {
  if (choice.kind === 'audio') return 'bestaudio/best';
  const height = choice.maxHeight;
  const ext = choice.container;
  return [
    `best[height<=${height}][ext=${ext}]`,
    `best[height<=${height}]`,
    `bestvideo[height<=${height}][ext=${ext}]+bestaudio[ext=m4a]`,
    `bestvideo[height<=${height}]+bestaudio`,
    `best[height<=${height}]`,
    'best',
  ].join('/');
}

/** Аргументы yt-dlp для метаданных. `-J` печатает JSON в stdout. */
export function probeArgs(url: string): string[] {
  return [
    '--no-warnings',
    '--no-playlist',
    '--no-cache-dir',
    '--skip-download',
    '--socket-timeout', '20',
    '-J',
    url,
  ];
}

export type DownloadArgsOptions = {
  choice: QualityChoice;
  url: string;
  outputTemplate: string;
  ffmpegPath?: string;
  /** Файл, куда yt-dlp после скачивания запишет заголовок (для имени файла). */
  titleFile?: string;
  /**
   * Сколько фрагментов тянуть одновременно (`-N`).
   *
   * yt-dlp по умолчанию качает фрагменты HLS/DASH по одному, и на канале с
   * задержкой это упирается в RTT на каждый фрагмент. У самого yt-dlp это
   * отдельный флаг именно потому, что «параллельно всегда» тоже неверно:
   * серверы с лимитом на соединение начинают отвечать 429.
   */
  concurrentFragments?: number;
};

export const DEFAULT_CONCURRENT_FRAGMENTS = 4;
export const MAX_CONCURRENT_FRAGMENTS = 16;

/** Число одновременных фрагментов yt-dlp в допустимых пределах. */
export function normalizeFragments(value: number | undefined): number {
  if (value == null || !Number.isFinite(value)) return DEFAULT_CONCURRENT_FRAGMENTS;
  return Math.max(1, Math.min(MAX_CONCURRENT_FRAGMENTS, Math.round(value)));
}

/** Аргументы yt-dlp для скачивания с построчным прогрессом. */
export function downloadArgs(options: DownloadArgsOptions): string[] {
  const { choice, url, outputTemplate } = options;
  const args = [
    '--no-warnings',
    '--no-playlist',
    '--no-cache-dir',
    '--newline',
    '--no-mtime',
    '--socket-timeout', '30',
    '--retries', '3',
    '--fragment-retries', '3',
    '--concurrent-fragments', String(normalizeFragments(options.concurrentFragments)),
    '--progress-template', 'download:UVD_PROGRESS %(progress.status)s %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s %(progress.speed)s %(progress.eta)s',
    '--progress-template', 'postprocess:UVD_POST %(progress.status)s',
    '-o', outputTemplate,
  ];
  if (options.titleFile) args.push('--print-to-file', 'after_move:UVD_TITLE %(title)s', options.titleFile);
  if (options.ffmpegPath) args.push('--ffmpeg-location', options.ffmpegPath);
  if (choice.kind === 'audio') {
    args.push('-x', '--audio-format', choice.format === 'mp3' ? 'mp3' : 'm4a');
    if (choice.format === 'mp3') args.push('--audio-quality', '0');
  } else {
    args.push('-f', formatSelector(choice), '--merge-output-format', choice.container);
  }
  args.push(url);
  return args;
}

/** Имя метафайла внутри каталога задачи. С точкой, чтобы не попасть в выдачу. */
export const TITLE_FILE_NAME = '.uvd-title.txt';
