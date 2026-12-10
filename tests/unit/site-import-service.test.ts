import { describe, expect, it, vi } from 'vitest';

/**
 * Проверяет чистую часть протокола helper'а на уровне форматов и токенов,
 * которые уходят на провод. Сетевой путь уже покрыт
 * `tests/integration/companion-helper.test.ts` и `tests/unit/companion-client.test.ts`.
 */

// webextension-polyfill в service worker использует browser.downloads, поэтому
// импорт site-import.ts в Node теряет смысл. Здесь проверяются только функции без него.

describe('качество в аргументах yt-dlp', () => {
  it('строит селектор от высоты и не выходит за потолок', async () => {
    const { formatSelector } = await import('../../helper/args');
    const selector = formatSelector({ kind: 'video', maxHeight: 720, container: 'mp4', label: '720p' });
    const parts = selector.split('/');
    expect(parts[0]).toBe('best[height<=720][ext=mp4]');
    expect(parts).toContain('bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]');
    // Резервный 'best' идёт последним и не должен выбирать выше потолка раньше времени.
    expect(parts[parts.length - 1]).toBe('best');
  });

  it('для webm просит webm-контейнер', async () => {
    const { formatSelector } = await import('../../helper/args');
    expect(formatSelector({ kind: 'video', maxHeight: 1080, container: 'webm', label: '1080p' })).toContain('[ext=webm]');
  });

  it('для звука не задаёт видеоформат', async () => {
    const { formatSelector } = await import('../../helper/args');
    expect(formatSelector({ kind: 'audio', format: 'm4a', label: 'звук' })).toBe('bestaudio/best');
  });

  it('добавляет извлечение аудио и не трогает видеоформат', async () => {
    const { downloadArgs } = await import('../../helper/args');
    const args = downloadArgs({
      choice: { kind: 'audio', format: 'mp3', label: 'звук' },
      url: 'https://vk.com/video-1_2',
      outputTemplate: '/tmp/x/media.%(ext)s',
    }).join(' ');
    expect(args).toContain('-x');
    expect(args).toContain('--audio-format mp3');
    expect(args).not.toContain('-f best');
    expect(args).toContain('--no-playlist');
    expect(args).toContain('--no-mtime');
  });

  it('для видео передаёт селектор и контейнер', async () => {
    const { downloadArgs } = await import('../../helper/args');
    const args = downloadArgs({
      choice: { kind: 'video', maxHeight: 480, container: 'mp4', label: '480p' },
      url: 'https://youtu.be/dQw4w9WgXcQ',
      outputTemplate: '/tmp/x/media.%(ext)s',
    }).join(' ');
    expect(args).toContain('--merge-output-format mp4');
    expect(args).toContain('best[height<=480][ext=mp4]');
  });

  it('просит yt-dlp качать фрагменты параллельно и повторять обрывы', async () => {
    const { downloadArgs, DEFAULT_CONCURRENT_FRAGMENTS, MAX_CONCURRENT_FRAGMENTS, normalizeFragments } = await import('../../helper/args');
    const args = downloadArgs({
      choice: { kind: 'video', maxHeight: 720, container: 'mp4', label: '720p' },
      url: 'https://youtu.be/dQw4w9WgXcQ',
      outputTemplate: '/tmp/x/media.%(ext)s',
    });
    const fragments = args[args.indexOf('--concurrent-fragments') + 1];
    expect(Number(fragments)).toBe(DEFAULT_CONCURRENT_FRAGMENTS);
    expect(args).toContain('--fragment-retries');
    expect(normalizeFragments(999)).toBe(MAX_CONCURRENT_FRAGMENTS);
    expect(normalizeFragments(0)).toBe(1);
    expect(normalizeFragments(Number.NaN)).toBe(DEFAULT_CONCURRENT_FRAGMENTS);
    expect(normalizeFragments(3)).toBe(3);
  });

  it('пишет заголовок в отдельный файл для имени', async () => {
    const { downloadArgs, TITLE_FILE_NAME } = await import('../../helper/args');
    const args = downloadArgs({
      choice: { kind: 'video', maxHeight: 480, container: 'mp4', label: '480p' },
      url: 'https://vk.com/video-1_2',
      outputTemplate: '/tmp/x/media.%(ext)s',
      titleFile: `/tmp/x/${TITLE_FILE_NAME}`,
    }).join(' ');
    expect(args).toContain('--print-to-file');
    expect(args).toContain('UVD_TITLE %(title)s');
  });

  it('не передаёт путь к ffmpeg, если он не задан', async () => {
    const { downloadArgs } = await import('../../helper/args');
    const args = downloadArgs({
      choice: { kind: 'video', maxHeight: 480, container: 'mp4', label: '480p' },
      url: 'https://vk.com/video-1_2',
      outputTemplate: '/tmp/x/media.%(ext)s',
    }).join(' ');
    expect(args).not.toContain('--ffmpeg-location');
  });

  it('передаёт путь к ffmpeg, если он задан', async () => {
    const { downloadArgs } = await import('../../helper/args');
    const args = downloadArgs({
      choice: { kind: 'video', maxHeight: 480, container: 'mp4', label: '480p' },
      url: 'https://vk.com/video-1_2',
      outputTemplate: '/tmp/x/media.%(ext)s',
      ffmpegPath: '/opt/ffmpeg',
    }).join(' ');
    expect(args).toContain('--ffmpeg-location /opt/ffmpeg');
  });
});

describe('мок-проверка того, что ничего лишнего не уходит в yt-dlp', () => {
  it('в аргументах нет cookie, прокси и обхода геоблока', async () => {
    const { downloadArgs, probeArgs } = await import('../../helper/args');
    const all = [
      ...probeArgs('https://vk.com/video-1_2'),
      ...downloadArgs({
        choice: { kind: 'video', maxHeight: 480, container: 'mp4', label: '480p' },
        url: 'https://vk.com/video-1_2',
        outputTemplate: '/tmp/x/media.%(ext)s',
      }),
    ].join(' ');
    for (const flag of ['--cookies', 'cookies-from-browser', '--proxy', '--geo-bypass', '--impersonate', '--username', '--password']) {
      expect(all, flag).not.toContain(flag);
    }
  });
});

describe('выбор качества не может выйти за пределы', () => {
  it('не принимает качество выше 4320 или ниже 16', async () => {
    const { parseChoiceToken } = await import('../../extension/src/common/site-import');
    expect(parseChoiceToken('v:4320:mp4')).not.toBeNull();
    expect(parseChoiceToken('v:4321:mp4')).toBeNull();
    expect(parseChoiceToken('v:15:mp4')).toBeNull();
    expect(parseChoiceToken('v:16:mp4')).not.toBeNull();
  });

  it('не принимает качество без контейнера из белого списка', async () => {
    const { parseChoiceToken } = await import('../../extension/src/common/site-import');
    expect(parseChoiceToken('v:720:mkv')).toBeNull();
    expect(parseChoiceToken('v:720:mp4')).not.toBeNull();
  });

  it('игнорирует лишние поля и пробелы в токене', async () => {
    const { parseChoiceToken } = await import('../../extension/src/common/site-import');
    expect(parseChoiceToken(' v:720:mp4 ')).not.toBeNull();
    expect(parseChoiceToken('v:720:mp4;rm -rf /')).toBeNull();
    expect(parseChoiceToken('v:720:mp4/../x')).toBeNull();
  });
});

describe('сборка не тащит helper в расширение', () => {
  it('в бандлах расширения нет child_process и node-модулей', async () => {
    const { readFile } = await import('node:fs/promises');
    for (const file of ['background.js', 'popup.js', 'options.js', 'offscreen.js', 'content-isolated.js', 'content-main.js']) {
      const text = await readFile(new URL(`../../dist/chrome/${file}`, import.meta.url), 'utf8').catch(() => '');
      if (!text) continue;
      expect(text, file).not.toContain('node:child_process');
      expect(text, file).not.toMatch(/require\(["']child_process["']\)/);
    }
  });
});

describe('идентификатор площадки не подменяется путём', () => {
  it('detectSiteImport отбрасывает попытки выйти из каталога', async () => {
    const { detectSiteImport } = await import('../../extension/src/common/site-import');
    // URL нормализует `..`, и путь теряет вид ролика — это правильный отказ.
    expect(detectSiteImport('https://vk.com/video-1_2/../../etc/passwd')).toBeNull();
    expect(detectSiteImport('https://vk.com/video_ext.php?oid=1&id=2%2F..%2F..')).toBeNull();
    expect(detectSiteImport('https://www.youtube.com/watch?v=dQw4w9WgXcQ&v=evil')).toMatchObject({ id: 'dQw4w9WgXcQ' });
  });
});

describe('отмена не оставляет процесс висеть', () => {
  it('cancel() доводит задачу до cancelled через HTTP-путь', async () => {
    const { startCompanion } = await import('../../helper/server');
    const { CompanionClient } = await import('../../extension/src/common/companion-client');
    const app = await startCompanion({
      port: 0,
      runner: {
        spawn(args) {
          if (args.includes('-J')) {
            return { done: Promise.resolve({ code: 0, stdout: JSON.stringify({ formats: [{ format_id: 'x', ext: 'mp4', height: 480 }] }), stderr: '' }), cancel: () => undefined };
          }
          return {
            done: new Promise((resolve) => setTimeout(() => resolve({ code: null, stdout: '', stderr: '' }), 500)),
            cancel: () => undefined,
          };
        },
        ytdlp: () => Promise.resolve({ ok: true, version: '1' }),
        ffmpeg: () => Promise.resolve({ ok: true }),
      },
    });
    try {
      const client = new CompanionClient({ baseUrl: `http://127.0.0.1:${app.port}` });
      const started = await client.startJob('vk', '1_2', 'v:480:mp4');
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      await client.cancel(started.value.id);
      const settled = await client.waitFor(started.value.id, { pollMs: 20 });
      expect(settled.ok).toBe(true);
      if (settled.ok) expect(settled.value.state).toBe('cancelled');
    } finally {
      await app.close();
    }
  });
});

describe('лишние вызовы не проходят', () => {
  it('неизвестный маршрут возвращает not-found в формате ошибки', async () => {
    const { startCompanion } = await import('../../helper/server');
    const app = await startCompanion({
      port: 0,
      runner: {
        spawn: () => ({ done: Promise.resolve({ code: 0, stdout: '{}', stderr: '' }), cancel: () => undefined }),
        ytdlp: () => Promise.resolve({ ok: true }),
        ffmpeg: () => Promise.resolve({ ok: true }),
      },
    });
    try {
      const response = await fetch(`http://127.0.0.1:${app.port}/v1/nope`);
      expect(response.status).toBe(404);
      const body = await response.json() as { error?: { code?: string } };
      expect(body.error?.code).toBe('not-found');
    } finally {
      await app.close();
    }
  });

  it('не запускает задачу с качеством выше допустимого', async () => {
    const { startCompanion } = await import('../../helper/server');
    const spy = vi.fn();
    const app = await startCompanion({
      port: 0,
      runner: {
        spawn: (...args: unknown[]) => {
          spy(...args);
          return { done: Promise.resolve({ code: 0, stdout: '{}', stderr: '' }), cancel: () => undefined };
        },
        ytdlp: () => Promise.resolve({ ok: true }),
        ffmpeg: () => Promise.resolve({ ok: true }),
      },
    });
    try {
      const response = await fetch(`http://127.0.0.1:${app.port}/v1/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ site: 'vk', id: '1_2', choice: 'v:9999:mp4' }),
      });
      expect(response.status).toBe(400);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});
