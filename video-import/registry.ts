import { localFileAdapter } from './local-file';
import type { VideoImportAdapter } from './types';
import { ytdlpAdapter } from './ytdlp';

/**
 * Адаптеры публичной сборки. `yt-dlp` здесь есть, но `canHandle` возвращает
 * false, пока пользователь не включил импорт с площадок в настройках: так
 * функция выключена по умолчанию без «мёртвого» кода.
 */
export function publicAdapters(): VideoImportAdapter[] {
  return [localFileAdapter, ytdlpAdapter];
}

/** Адаптеры, которые работают только в dev-сборке: для проверки и разработки. */
export function experimentalAdapters(): VideoImportAdapter[] {
  return [ytdlpAdapter];
}

export function resolveAdapter(source: string, experimental = false): VideoImportAdapter | null {
  const pool = experimental ? [...publicAdapters(), ...experimentalAdapters()] : publicAdapters();
  return pool.find((adapter) => adapter.canHandle(source)) ?? null;
}

export function allAdapters(): VideoImportAdapter[] {
  const seen = new Map<string, VideoImportAdapter>();
  for (const adapter of [...publicAdapters(), ...experimentalAdapters()]) seen.set(adapter.id, adapter);
  return [...seen.values()];
}
