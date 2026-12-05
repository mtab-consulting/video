import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { publicAdapters, resolveAdapter } from '../../video-import/registry';
import {
  configureYtdlpAdapter,
  ytdlpAdapter,
  ytdlpEnableBlockers,
  ytdlpLicense,
} from '../../video-import/ytdlp';

const scratch: string[] = [];

afterEach(async () => {
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  configureYtdlpAdapter({ enabled: false, companionUrl: 'http://127.0.0.1:8791' });
});

describe('импорт локального файла', () => {
  it('отдаёт путь, размер и границы фрагмента', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'nile-import-'));
    scratch.push(dir);
    const file = path.join(dir, 'clip.mp4');
    await writeFile(file, Buffer.from('ftyp-local-test'));
    const adapter = resolveAdapter(file);
    expect(adapter?.id).toBe('local-file');
    const result = await adapter!.importMedia({ source: file, startSec: 1.5, endSec: 4 });
    expect(result).toMatchObject({
      status: 'ready',
      adapterId: 'local-file',
      filePath: file,
      bytes: Buffer.byteLength('ftyp-local-test'),
      startSec: 1.5,
      endSec: 4,
    });
  });

  it('отклоняет пустой файл, каталог и конец раньше начала', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'nile-import-'));
    scratch.push(dir);
    const empty = path.join(dir, 'empty.mp4');
    await writeFile(empty, Buffer.alloc(0));
    const adapter = publicAdapters()[0]!;
    expect((await adapter.importMedia({ source: empty })).status).toBe('rejected');
    expect((await adapter.importMedia({ source: dir })).status).toBe('rejected');
    const backwards = await adapter.importMedia({ source: empty, startSec: 3, endSec: 1 });
    const missing = await adapter.importMedia({ source: path.join(dir, 'missing.mp4') });
    expect(backwards.status === 'rejected' && backwards.reason).toMatch(/раньше/);
    expect(missing.status === 'rejected' && missing.reason).toMatch(/не найден/);
  });
});

describe('площадочный адаптер yt-dlp', () => {
  it('выключен по умолчанию и не берёт ссылки', () => {
    expect(ytdlpAdapter.canHandle('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe(false);
    expect(ytdlpAdapter.canHandle('https://vk.com/video-1_2')).toBe(false);
    expect(resolveAdapter('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBeNull();
    // Даже в экспериментальном наборе ссылка не перехватывается до согласия.
    expect(resolveAdapter('https://youtu.be/dQw4w9WgXcQ', true)).toBeNull();
  });

  it('отказывает без согласия и не ходит в helper', async () => {
    let called = false;
    configureYtdlpAdapter({ enabled: false, fetchImpl: async () => { called = true; return new Response('{}'); } });
    const result = await ytdlpAdapter.importMedia({ source: 'https://youtu.be/dQw4w9WgXcQ' });
    expect(result.status).toBe('needs-opt-in');
    if (result.status === 'needs-opt-in') expect(result.blockers).toEqual([...ytdlpEnableBlockers]);
    expect(called).toBe(false);
  });

  it('после включения берёт ссылки YouTube и VK и только их', () => {
    configureYtdlpAdapter({ enabled: true });
    expect(ytdlpAdapter.canHandle('https://youtu.be/dQw4w9WgXcQ')).toBe(true);
    expect(ytdlpAdapter.canHandle('https://vk.ru/video-1_2')).toBe(true);
    expect(ytdlpAdapter.canHandle('https://example.test/a.mp4')).toBe(false);
    expect(ytdlpAdapter.canHandle('https://www.youtube.com/feed/subscriptions')).toBe(false);
    expect(resolveAdapter('https://youtu.be/dQw4w9WgXcQ', true)?.id).toBe('yt-dlp');
  });

  it('отдаёт helper-error, если helper недоступен', async () => {
    configureYtdlpAdapter({
      enabled: true,
      fetchImpl: async () => {
        throw new TypeError('Failed to fetch');
      },
    });
    const result = await ytdlpAdapter.importMedia({ source: 'https://youtu.be/dQw4w9WgXcQ' });
    expect(result.status).toBe('helper-error');
    if (result.status === 'helper-error') expect(result.error.code).toBe('helper-unreachable');
  });

  it('отдаёт source-error для приватного ролика', async () => {
    configureYtdlpAdapter({
      enabled: true,
      fetchImpl: async (input) => {
        const path = new URL(String(input)).pathname;
        if (path === '/v1/health') {
          return Response.json({ ok: true, version: '0.1.0', protocolVersion: 1, ytdlp: { ok: true }, ffmpeg: { ok: true } });
        }
        return Response.json({ formats: [], error: { code: 'private', detail: 'This video is private' } });
      },
    });
    const result = await ytdlpAdapter.importMedia({ source: 'https://youtu.be/dQw4w9WgXcQ' });
    expect(result.status).toBe('source-error');
    if (result.status === 'source-error') expect(result.error.code).toBe('private');
  });

  it('отдаёт resolved с форматами, когда helper работает', async () => {
    configureYtdlpAdapter({
      enabled: true,
      fetchImpl: async (input) => {
        const path = new URL(String(input)).pathname;
        if (path === '/v1/health') {
          return Response.json({ ok: true, version: '0.1.0', protocolVersion: 1, ytdlp: { ok: true, version: '1' }, ffmpeg: { ok: true } });
        }
        return Response.json({
          title: 'Ролик',
          durationSec: 20,
          formats: [{ id: 'url480', ext: 'mp4', height: 480 }],
        });
      },
    });
    const result = await ytdlpAdapter.importMedia({ source: 'https://vk.com/video-1_2' });
    expect(result).toMatchObject({ status: 'resolved', site: 'vk', id: '-1_2', title: 'Ролик', durationSec: 20 });
    if (result.status === 'resolved') expect(result.formats).toHaveLength(1);
  });

  it('сообщает об отсутствии yt-dlp отдельным кодом', async () => {
    configureYtdlpAdapter({
      enabled: true,
      fetchImpl: async () => Response.json({
        ok: true,
        version: '0.1.0',
        protocolVersion: 1,
        ytdlp: { ok: false, error: 'yt-dlp не найден в PATH' },
        ffmpeg: { ok: true },
      }),
    });
    const result = await ytdlpAdapter.importMedia({ source: 'https://youtu.be/dQw4w9WgXcQ' });
    expect(result.status).toBe('helper-error');
    if (result.status === 'helper-error') expect(result.error.code).toBe('ytdlp-missing');
  });
});

describe('лицензия и границы', () => {
  it('фиксирует лицензии и что ffmpeg только LGPL', () => {
    expect(ytdlpLicense).toMatchObject({ project: 'yt-dlp', license: 'Unlicense', ffmpeg: 'LGPL-only' });
  });

  it('не запускает процесс из кода расширения или адаптера', async () => {
    const adapter = await readFile(new URL('../../video-import/ytdlp.ts', import.meta.url), 'utf8');
    expect(adapter).not.toMatch(/child_process|spawn\(|execFile/);
    const background = await readFile(new URL('../../extension/src/background/index.ts', import.meta.url), 'utf8');
    const popup = await readFile(new URL('../../extension/src/ui/popup/popup.ts', import.meta.url), 'utf8');
    expect(background).not.toMatch(/child_process|spawn\(/);
    expect(popup).not.toMatch(/child_process|spawn\(/);
  });

  it('не тянет cookie браузера в адаптер или helper', async () => {
    const adapter = await readFile(new URL('../../video-import/ytdlp.ts', import.meta.url), 'utf8');
    expect(adapter).not.toMatch(/cookies-from-browser|browser\.cookies/);
    const helper = await readFile(new URL('../../helper/main.ts', import.meta.url), 'utf8');
    expect(helper).not.toMatch(/cookies/);
  });
});
