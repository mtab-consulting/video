import { ensureMedia } from './media-cache';

/**
 * CLI-обёртка над кешем медиафикстур.
 *
 * `npm run generate:media` по-прежнему работает, но теперь идемпотентно:
 * при валидном кеше ffmpeg не запускается. `--force` пересобирает заново.
 */

const force = process.argv.includes('--force') || process.argv.includes('-f');

const result = await ensureMedia({
  force,
  log: (line) => console.log(line),
});

const tail = result.generated ? 'записаны в fixtures/media' : 'уже готовы в fixtures/media';
console.log(`Тестовые ролики ${tail} (${result.elapsedMs} мс).`);
