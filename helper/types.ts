export type YtdlpOutcome = {
  code: number | null;
  stdout: string;
  stderr: string;
};

export type YtdlpHandle = {
  done: Promise<YtdlpOutcome>;
  cancel: () => void;
};

export type BinaryInfo = {
  ok: boolean;
  version?: string;
  path?: string;
  error?: string;
};

/**
 * Исполнитель yt-dlp. Отделён от HTTP-сервера, чтобы тесты могли подставить
 * фейк и проверить протокол без настоящего бинарника и без сети.
 */
export type YtdlpRunner = {
  /** Запускает yt-dlp; `onStdoutLine` получает stdout построчно. */
  spawn(args: string[], onStdoutLine?: (line: string) => void): YtdlpHandle;
  ytdlp(): Promise<BinaryInfo>;
  ffmpeg(): Promise<BinaryInfo>;
};
