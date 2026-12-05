import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CACHE_DIR,
  MEDIA_DIR,
  REQUIRED_ARTIFACTS,
  ensureMedia,
  mediaStatus,
  recipeRevision,
} from '../../fixtures/media-cache';

/**
 * Тесты кеша медиафикстур. Генерацию ffmpeg здесь не проверяем: она зависит от
 * сборки ffmpeg на машине. Проверяем ровно то, что ломалось — что «файлы есть»
 * считается верно и что битый кеш заставляет пересобрать.
 */

let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(path.join(os.tmpdir(), 'uvd-media-cache-'));
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** Кладёт минимальный набор файлов, проходящий проверку размеров. */
function writeFakeMedia(dir: string): void {
  mkdirSync(dir, { recursive: true });
  for (const artifact of REQUIRED_ARTIFACTS) {
    writeFileSync(path.join(dir, artifact.file), Buffer.alloc(artifact.minBytes, 1));
  }
  // Плейлисты должны ссылаться на существующие файлы.
  writeFileSync(path.join(dir, 'hls-vod.m3u8'), '#EXTM3U\n#EXTINF:1,\nhls-vod-seg-0.ts\n#EXT-X-ENDLIST\n');
  writeFileSync(path.join(dir, 'hls-fmp4.m3u8'), '#EXTM3U\n#EXT-X-MAP:URI="hls-fmp4-init.mp4"\n#EXTINF:1,\nhls-fmp4-seg-0.m4s\n#EXT-X-ENDLIST\n');
  writeFileSync(path.join(dir, 'hls-signed.m3u8'), '#EXTM3U\n#EXTINF:1,\nhls-vod-seg-0.ts?token=keepme\n#EXT-X-ENDLIST\n');
  writeFileSync(path.join(dir, 'hls-fmp4-seg-0.m4s'), Buffer.alloc(64, 1));
  // Штамп кеша: без него набор считается неготовым.
  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(path.join(CACHE_DIR, 'manifest.json'), `${JSON.stringify({ revision: recipeRevision() })}\n`);
}

describe('кеш медиафикстур', () => {
  it('без файлов статус говорит, чего не хватает', () => {
    const status = mediaStatus(scratch);
    expect(status.ok).toBe(false);
    expect(status.detail).toContain('sample.mp4');
  });

  it('набор нужных файлов и штамп означают «готово»', () => {
    writeFakeMedia(scratch);
    const status = mediaStatus(scratch);
    expect(status.ok).toBe(true);
    expect(status.detail).toContain('файлов');
  });

  it('слишком маленький файл считается битым', () => {
    writeFakeMedia(scratch);
    writeFileSync(path.join(scratch, 'sample.mp4'), Buffer.alloc(10, 1));
    const status = mediaStatus(scratch);
    expect(status.ok).toBe(false);
    expect(status.detail).toContain('sample.mp4');
    expect(status.detail).toContain('меньше');
  });

  it('ссылка плейлиста в никуда ломает кеш', () => {
    writeFakeMedia(scratch);
    writeFileSync(path.join(scratch, 'hls-vod.m3u8'), '#EXTM3U\n#EXTINF:1,\nghost-seg.ts\n#EXT-X-ENDLIST\n');
    const status = mediaStatus(scratch);
    expect(status.ok).toBe(false);
    expect(status.detail).toContain('ghost-seg.ts');
  });

  it('чужой штамп рецепта заставляет пересобрать', () => {
    writeFakeMedia(scratch);
    writeFileSync(path.join(CACHE_DIR, 'manifest.json'), `${JSON.stringify({ revision: 'not-this-build' })}\n`);
    const status = mediaStatus(scratch);
    expect(status.ok).toBe(false);
    expect(status.detail).toContain('рецепт');
  });

  it('ревизия рецепта стабильна между вызовами', () => {
    expect(recipeRevision()).toBe(recipeRevision());
    expect(recipeRevision()).toMatch(/^[0-9a-f]{16}$/);
  });

  it('на тёплом кеше ensureMedia не трогает ffmpeg', async () => {
    writeFakeMedia(scratch);
    const before = readFileSync(path.join(scratch, 'sample.mp4'));
    const lines: string[] = [];
    const result = await ensureMedia({ dir: scratch, log: (line) => lines.push(line) });
    expect(result.generated).toBe(false);
    expect(readFileSync(path.join(scratch, 'sample.mp4'))).toEqual(before);
    expect(lines.join('\n')).toContain('генерация не нужна');
  });

  it('рабочий каталог по умолчанию — fixtures/media, кеш рядом, но не внутри', () => {
    expect(path.basename(MEDIA_DIR)).toBe('media');
    expect(CACHE_DIR.startsWith(MEDIA_DIR + path.sep)).toBe(false);
    expect(existsSync(path.dirname(MEDIA_DIR))).toBe(true);
  });

  it('после ensureMedia в media не остаётся мусора прошлых прогонов', async () => {
    // Имитируем старый сегмент, которого нет в новом наборе.
    await ensureMedia({ log: () => undefined });
    const stale = path.join(MEDIA_DIR, 'hls-vod-seg-99.ts');
    writeFileSync(stale, 'stale');
    try {
      await ensureMedia({ force: true, log: () => undefined });
      expect(existsSync(stale)).toBe(false);
      for (const artifact of REQUIRED_ARTIFACTS) {
        expect(statSync(path.join(MEDIA_DIR, artifact.file)).size).toBeGreaterThan(0);
      }
    } finally {
      rmSync(stale, { force: true });
    }
  });
});
