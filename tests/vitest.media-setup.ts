import { ensureMedia } from '../fixtures/media-cache';

/**
 * globalSetup Vitest: гарантирует медиафикстуры до первого теста.
 * На валидном кеше ffmpeg не запускается, поэтому повторный прогон быстрый.
 */
export default async function setup(): Promise<void> {
  await ensureMedia({
    log: (line) => console.log(`[media] ${line}`),
  });
}
