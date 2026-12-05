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
};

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
