import { localFileAdapter } from './local-file';
import type { VideoImportAdapter } from './types';
import { ytdlpAdapter } from './ytdlp';

/** Адаптеры публичной сборки. yt-dlp сюда не входит. */
export function publicAdapters(): VideoImportAdapter[] {
  return [localFileAdapter];
}

/** Экспериментальные адаптеры. Их нет в сборке расширения. */
export function experimentalAdapters(): VideoImportAdapter[] {
  return [ytdlpAdapter];
}

export function resolveAdapter(source: string, experimental = false): VideoImportAdapter | null {
  const pool = experimental ? [...publicAdapters(), ...experimentalAdapters()] : publicAdapters();
  return pool.find((adapter) => adapter.shipped && adapter.canHandle(source))
    ?? (experimental ? pool.find((adapter) => adapter.canHandle(source)) ?? null : null);
}
