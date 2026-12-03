import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { experimentalAdapters, publicAdapters, resolveAdapter } from '../../video-import/registry';
import { ytdlpAdapter, ytdlpEnableBlockers, ytdlpLicense } from '../../video-import/ytdlp';

const scratch: string[] = [];

afterEach(async () => {
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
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

describe('экспериментальный yt-dlp', () => {
  it('не входит в публичный набор и не запускает загрузку', async () => {
    expect(publicAdapters().map((adapter) => adapter.id)).toEqual(['local-file']);
    expect(experimentalAdapters().map((adapter) => adapter.id)).toEqual(['yt-dlp']);
    expect(ytdlpAdapter.shipped).toBe(false);
    expect(resolveAdapter('https://www.youtube.com/watch?v=abc')).toBeNull();
    expect(resolveAdapter('https://youtu.be/abc', true)?.id).toBe('yt-dlp');
    const result = await ytdlpAdapter.importMedia({ source: 'https://www.youtube.com/watch?v=abc', startSec: 0, endSec: 5 });
    expect(result.status).toBe('needs-legal-review');
    if (result.status === 'needs-legal-review') expect(result.blockers).toEqual([...ytdlpEnableBlockers]);
    expect(ytdlpLicense).toMatchObject({ project: 'yt-dlp', license: 'Unlicense', ffmpeg: 'LGPL-only' });
  });

  it('не содержит запуска процесса и не попадает в сборку расширения', async () => {
    const source = await readFile(new URL('../../video-import/ytdlp.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/child_process|spawn\(|execFile/);
    const background = await readFile(new URL('../../extension/src/background/index.ts', import.meta.url), 'utf8');
    const popup = await readFile(new URL('../../extension/src/ui/popup/popup.ts', import.meta.url), 'utf8');
    expect(background).not.toMatch(/video-import|ytdlp/);
    expect(popup).not.toMatch(/video-import|ytdlp/);
  });
});
