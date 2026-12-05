import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Подготовка медиафикстур для тестов.
 *
 * Файлы в `fixtures/media` не хранятся в репозитории: они в `.gitignore` и
 * создаются ffmpeg'ом. Раньше это делал только первый шаг `npm test`, поэтому
 * прямой `vitest run` или `npx playwright test` на чистом клоне падал на 404.
 *
 * Теперь генерацию гарантируют globalSetup обоих раннеров. Готовые файлы
 * кешируются на диске: штамп в `fixtures/.media-cache/manifest.json` хранит
 * отпечаток рецепта, и повторный прогон не запускает ffmpeg вовсе.
 */

const here = (): string => {
  try {
    return path.dirname(fileURLToPath(import.meta.url));
  } catch {
    return process.cwd();
  }
};

export const FIXTURES_DIR = here();
export const MEDIA_DIR = path.join(FIXTURES_DIR, 'media');
/** Кеш лежит вне `media/`, чтобы его не отдавал фикстур-сервер. */
export const CACHE_DIR = path.join(FIXTURES_DIR, '.media-cache');
const STAMP_FILE = path.join(CACHE_DIR, 'manifest.json');
const LOCK_DIR = path.join(CACHE_DIR, 'lock');

/** Меняйте при изменении рецепта, если правка не попала в хеш исходников. */
export const MEDIA_RECIPE_VERSION = 1;

const LOCK_TIMEOUT_MS = 120_000;
const LOCK_STALE_MS = 5 * 60_000;

export type MediaArtifact = {
  file: string;
  /** Нижняя граница размера: ловит пустой или обрезанный файл. */
  minBytes: number;
};

/**
 * Что обязано быть на диске. Список намеренно короткий: плейлисты проверяются
 * отдельно по ссылкам, поэтому число сегментов может отличаться между версиями
 * ffmpeg и проверку не ломает.
 */
export const REQUIRED_ARTIFACTS: readonly MediaArtifact[] = [
  { file: 'sample.mp4', minBytes: 10_000 },
  { file: 'sample.webm', minBytes: 10_000 },
  // Плейлист из одного сегмента — около 47 Б, поэтому порог низкий:
  // целостность проверяется по ссылкам внутри плейлиста, а не по размеру.
  { file: 'hls-vod.m3u8', minBytes: 24 },
  { file: 'hls-vod-seg-0.ts', minBytes: 1_000 },
  { file: 'hls-fmp4.m3u8', minBytes: 24 },
  { file: 'hls-fmp4-init.mp4', minBytes: 100 },
  { file: 'hls-signed.m3u8', minBytes: 24 },
];

/** Плейлисты, у которых каждая относительная ссылка должна существовать. */
const PLAYLISTS = ['hls-vod.m3u8', 'hls-fmp4.m3u8', 'hls-signed.m3u8'];

/** Файлы, которые пересоздаёт генератор: остатки прошлых прогонов удаляются. */
const GENERATED_PATTERN = /^(?:hls-vod-seg-\d+\.ts|hls-fmp4-seg-\d+\.m4s|hls-(?:vod|fmp4|signed)\.m3u8|hls-fmp4-init\.mp4|sample\.(?:mp4|webm))$/;

export type EnsureOptions = {
  /** Пересобрать, даже если кеш валиден. */
  force?: boolean;
  /** Куда писать; по умолчанию `fixtures/media`. */
  dir?: string;
  /** Печатать ход работы; globalSetup молчит, CLI говорит. */
  log?: (line: string) => void;
};

export type EnsureResult = {
  generated: boolean;
  reason: string;
  dir: string;
  /** Сколько времени заняла проверка или генерация, мс. */
  elapsedMs: number;
};

/**
 * Гарантирует наличие медиафикстур. Возвращает, пришлось ли запускать ffmpeg:
 * при валидном кеше второй прогон не тратит время.
 */
export async function ensureMedia(options: EnsureOptions = {}): Promise<EnsureResult> {
  const started = Date.now();
  const dir = options.dir ?? MEDIA_DIR;
  const log = options.log ?? (() => undefined);
  mkdirSync(dir, { recursive: true });
  mkdirSync(CACHE_DIR, { recursive: true });
  const revision = recipeRevision();

  if (!options.force) {
    const cached = inspectCache(dir, revision);
    if (cached.ok) {
      log(`Медиафикстуры на месте, генерация не нужна (${cached.detail}).`);
      return { generated: false, reason: cached.detail, dir, elapsedMs: Date.now() - started };
    }
    log(`Нужна генерация медиафикстур: ${cached.detail}.`);
  } else {
    log('Медиафикстуры пересобираются принудительно.');
  }

  const result = await withLock(async () => {
    // Пока ждали блокировку, соседний процесс мог всё собрать.
    if (!options.force) {
      const again = inspectCache(dir, revision);
      if (again.ok) return { generated: false, detail: `собрал другой процесс: ${again.detail}` };
    }
    const built = buildMedia(dir, revision, log);
    return { generated: true, detail: built };
  });

  return {
    generated: result.generated,
    reason: result.detail,
    dir,
    elapsedMs: Date.now() - started,
  };
}

/** Проверка без генерации: удобно в тестах и при отладке. */
export function mediaStatus(dir = MEDIA_DIR): { ok: boolean; detail: string } {
  return inspectCache(dir, recipeRevision());
}

/** Отпечаток рецепта: версия плюс содержимое файлов, где живут команды ffmpeg. */
export function recipeRevision(): string {
  const hash = createHash('sha256');
  hash.update(`v${MEDIA_RECIPE_VERSION}\u001f`);
  for (const file of ['media-cache.ts', 'generate-media.ts']) {
    const full = path.join(FIXTURES_DIR, file);
    try {
      hash.update(readFileSync(full, 'utf8'));
      hash.update('\u001e');
    } catch {
      hash.update(`missing:${file}\u001e`);
    }
  }
  return hash.digest('hex').slice(0, 16);
}

function inspectCache(dir: string, revision: string): { ok: boolean; detail: string } {
  for (const artifact of REQUIRED_ARTIFACTS) {
    const file = path.join(dir, artifact.file);
    if (!existsSync(file)) return { ok: false, detail: `нет файла ${artifact.file}` };
    const size = statSync(file).size;
    if (size < artifact.minBytes) {
      return { ok: false, detail: `файл ${artifact.file} меньше ${artifact.minBytes} Б (${size} Б)` };
    }
  }
  for (const playlist of PLAYLISTS) {
    const missing = missingPlaylistTargets(dir, playlist);
    if (missing.length > 0) {
      return { ok: false, detail: `плейлист ${playlist} ссылается на отсутствующие ${missing.join(', ')}` };
    }
  }
  let stamp: { revision?: unknown } | undefined;
  try {
    stamp = JSON.parse(readFileSync(STAMP_FILE, 'utf8')) as { revision?: unknown };
  } catch {
    stamp = undefined;
  }
  if (stamp?.revision !== revision) {
    return { ok: false, detail: 'рецепт генерации изменился или нет штампа кеша' };
  }
  return { ok: true, detail: `файлов ${REQUIRED_ARTIFACTS.length}, рецепт ${revision}` };
}

function missingPlaylistTargets(dir: string, playlist: string): string[] {
  let text: string;
  try {
    text = readFileSync(path.join(dir, playlist), 'utf8');
  } catch {
    return [playlist];
  }
  const missing: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const name = line.split('?', 1)[0] ?? '';
    if (!name || /^[a-z]+:/i.test(name)) continue;
    if (!existsSync(path.join(dir, name))) missing.push(name);
  }
  return missing;
}

async function withLock<T>(job: () => Promise<T>): Promise<T> {
  mkdirSync(CACHE_DIR, { recursive: true });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      mkdirSync(LOCK_DIR);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (isStaleLock()) {
        rmSync(LOCK_DIR, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error('Не удалось взять блокировку генерации медиафикстур: другой процесс держит fixtures/.media-cache/lock дольше двух минут.');
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  try {
    return await job();
  } finally {
    rmSync(LOCK_DIR, { recursive: true, force: true });
  }
}

function isStaleLock(): boolean {
  try {
    return Date.now() - statSync(LOCK_DIR).mtimeMs > LOCK_STALE_MS;
  } catch {
    return false;
  }
}

/**
 * Генерация в отдельный каталог с последующим переносом: недоделанный прогон
 * не оставляет в `media/` смесь старых и новых файлов.
 */
function buildMedia(dir: string, revision: string, log: (line: string) => void): string {
  requireFfmpeg();
  const tmp = path.join(CACHE_DIR, `tmp-${process.pid}-${Date.now().toString(36)}`);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  try {
    log('Генерируем медиафикстуры через ffmpeg…');
    encodeMedia(tmp);
    verifyBuilt(tmp);
    publish(tmp, dir);
    writeFileSync(STAMP_FILE, `${JSON.stringify({ revision, builtAt: new Date().toISOString() }, null, 2)}\n`);
    return `сгенерировано ffmpeg, рецепт ${revision}`;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function requireFfmpeg(): void {
  const probe = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) {
    const cause = probe.error ? probe.error.message : `код ${probe.status}`;
    throw new Error(
      `Для генерации медиафикстур нужен ffmpeg, но запустить его не удалось (${cause}). `
      + 'Установите ffmpeg (и ffprobe для e2e-проверок) либо положите готовые файлы в fixtures/media вручную.',
    );
  }
}

function run(args: string[]): void {
  const result = spawnSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', ...args], { encoding: 'utf8' });
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim().split(/\r?\n/).slice(-6).join('\n');
    throw new Error(`ffmpeg завершился с кодом ${result.status}${detail ? `:\n${detail}` : ''}`);
  }
}

function encodeMedia(dir: string): void {
  const mp4 = path.join(dir, 'sample.mp4');
  const webm = path.join(dir, 'sample.webm');

  run([
    '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=24:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=2',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', '-movflags', '+faststart',
    mp4,
  ]);

  try {
    run([
      '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=24:duration=2',
      '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000:duration=2',
      '-c:v', 'libvpx', '-b:v', '300k', '-c:a', 'libvorbis', '-shortest',
      webm,
    ]);
  } catch {
    // Часть сборок ffmpeg идёт без libvorbis: тогда пишем Opus.
    run([
      '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=24:duration=2',
      '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000:duration=2',
      '-c:v', 'libvpx', '-b:v', '300k', '-c:a', 'libopus', '-shortest',
      webm,
    ]);
  }

  run([
    '-i', mp4,
    '-c', 'copy',
    '-f', 'hls',
    '-hls_time', '1',
    '-hls_playlist_type', 'vod',
    '-hls_segment_filename', path.join(dir, 'hls-vod-seg-%d.ts'),
    path.join(dir, 'hls-vod.m3u8'),
  ]);

  run([
    '-i', mp4,
    '-c', 'copy',
    '-f', 'hls',
    '-hls_time', '1',
    '-hls_playlist_type', 'vod',
    '-hls_segment_type', 'fmp4',
    '-hls_fmp4_init_filename', 'hls-fmp4-init.mp4',
    '-hls_segment_filename', path.join(dir, 'hls-fmp4-seg-%d.m4s'),
    path.join(dir, 'hls-fmp4.m3u8'),
  ]);

  const signed = readFileSync(path.join(dir, 'hls-vod.m3u8'), 'utf8')
    .split(/\r?\n/)
    .map((line) => (line && !line.startsWith('#') ? `${line}?token=keepme` : line))
    .join('\n');
  writeFileSync(path.join(dir, 'hls-signed.m3u8'), signed);
}

function verifyBuilt(dir: string): void {
  for (const artifact of REQUIRED_ARTIFACTS) {
    const file = path.join(dir, artifact.file);
    if (!existsSync(file)) throw new Error(`ffmpeg не создал ${artifact.file}`);
    const size = statSync(file).size;
    if (size < artifact.minBytes) throw new Error(`${artifact.file} получился меньше ${artifact.minBytes} Б (${size} Б)`);
  }
  for (const playlist of PLAYLISTS) {
    const missing = missingPlaylistTargets(dir, playlist);
    if (missing.length > 0) throw new Error(`${playlist} ссылается на отсутствующие ${missing.join(', ')}`);
  }
}

/** Переносит готовые файлы в `media/` и убирает сегменты прошлых прогонов. */
function publish(tmp: string, dir: string): void {
  const fresh = readdirSync(tmp);
  const keep = new Set(fresh);
  for (const existing of readdirSync(dir)) {
    if (keep.has(existing)) continue;
    if (!GENERATED_PATTERN.test(existing)) continue;
    rmSync(path.join(dir, existing), { force: true });
  }
  for (const file of fresh) {
    const target = path.join(dir, file);
    rmSync(target, { force: true });
    renameSync(path.join(tmp, file), target);
  }
}
