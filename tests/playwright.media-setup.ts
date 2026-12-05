import { ensureMedia } from '../fixtures/media-cache';

/**
 * globalSetup Playwright: e2e тоже читают `fixtures/media` (образцы MP4/WebM,
 * сегменты HLS). Без этого шага `npx playwright test` на чистом клоне падает.
 */
export default async function setup(): Promise<void> {
  await ensureMedia({
    log: (line) => console.log(`[media] ${line}`),
  });
}
