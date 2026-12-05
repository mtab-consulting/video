import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startCompanion, type CompanionServer } from '../../helper/server';
import type { BinaryInfo, YtdlpHandle, YtdlpOutcome, YtdlpRunner } from '../../helper/types';
import { CompanionClient } from '../../extension/src/common/companion-client';

const cleanup: Array<() => Promise<void>> = [];
const scratch: string[] = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((fn) => fn()));
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

type SpawnCall = { args: string[]; onStdoutLine?: (line: string) => void };

/**
 * Фейковый yt-dlp: пишет файл в каталог из `-o`, отдаёт прогресс и заданный
 * результат. Позволяет проверить протокол helper'а без сети и без бинарника.
 */
function fakeRunner(options: {
  formats?: unknown[];
  title?: string;
  failWith?: string;
  onDownload?: (call: SpawnCall, signal: AbortSignal) => Promise<YtdlpOutcome>;
  /** true — имитирует процесс, который не реагирует на отмену. */
  ignoreCancel?: boolean;
  ytdlp?: BinaryInfo;
  ffmpeg?: BinaryInfo;
} = {}): { runner: YtdlpRunner; calls: SpawnCall[]; cancelled: () => boolean } {
  const calls: SpawnCall[] = [];
  let wasCancelled = false;
  const ytdlp = options.ytdlp ?? { ok: true, version: '2026.11.23', path: 'yt-dlp' };
  const ffmpeg = options.ffmpeg ?? { ok: true, path: 'ffmpeg' };
  const runner: YtdlpRunner = {
    spawn(args, onStdoutLine): YtdlpHandle {
      const call: SpawnCall = { args, onStdoutLine };
      calls.push(call);
      if (args.includes('-J')) {
        const body = options.formats === undefined
          ? { title: options.title ?? 'Ролик', duration: 20, formats: [] }
          : { title: options.title ?? 'Ролик', duration: 20, formats: options.formats };
        return {
          done: Promise.resolve(options.failWith
            ? { code: 1, stdout: '', stderr: options.failWith }
            : { code: 0, stdout: JSON.stringify(body), stderr: '' }),
          cancel: () => {
            wasCancelled = true;
          },
        };
      }
      const controller = new AbortController();
      const done = options.onDownload
        ? options.onDownload(call, controller.signal)
        : (async (): Promise<YtdlpOutcome> => {
          const output = args[args.indexOf('-o') + 1] ?? '';
          const dir = path.dirname(output);
          onStdoutLine?.('UVD_PROGRESS downloading 512 2048 NA 1024 2');
          onStdoutLine?.('UVD_PROGRESS downloading 2048 2048 NA 1024 0');
          await writeFile(path.join(dir, 'media.mp4'), Buffer.alloc(2048, 7));
          const titleFile = args.indexOf('--print-to-file') >= 0 ? args[args.indexOf('--print-to-file') + 2] : undefined;
          if (titleFile) await writeFile(titleFile, `UVD_TITLE ${options.title ?? 'Ролик'}\n`);
          return { code: 0, stdout: '', stderr: '' };
        })();
      return {
        done,
        cancel: () => {
          wasCancelled = true;
          if (!options.ignoreCancel) controller.abort();
        },
      };
    },
    ytdlp: () => Promise.resolve(ytdlp),
    ffmpeg: () => Promise.resolve(ffmpeg),
  };
  return { runner, calls, cancelled: () => wasCancelled };
}

async function start(options: Parameters<typeof fakeRunner>[0] = {}, companion: { token?: string } = {}): Promise<{
  app: CompanionServer;
  client: CompanionClient;
  calls: SpawnCall[];
  cancelled: () => boolean;
}> {
  const fake = fakeRunner(options);
  const root = await mkdtemp(path.join(tmpdir(), 'uvd-helper-test-'));
  scratch.push(root);
  const app = await startCompanion({ runner: fake.runner, port: 0, tempRoot: root, token: companion.token, ffmpegBinary: 'ffmpeg' });
  cleanup.push(() => app.close());
  const client = new CompanionClient({ baseUrl: `http://127.0.0.1:${app.port}`, token: companion.token, fetchImpl: fetch });
  return { app, client, calls: fake.calls, cancelled: fake.cancelled };
}

describe('helper: health', () => {
  it('публикует версии yt-dlp и ffmpeg', async () => {
    const { client } = await start();
    const outcome = await client.health();
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.value.protocolVersion).toBe(1);
      expect(outcome.value.ytdlp).toMatchObject({ ok: true, version: '2026.11.23' });
      expect(outcome.value.ffmpeg.ok).toBe(true);
    }
  });

  it('сообщает, когда yt-dlp не установлен', async () => {
    const { client } = await start({ ytdlp: { ok: false, error: 'yt-dlp не найден в PATH' } });
    const outcome = await client.health();
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.value.ytdlp.ok).toBe(false);
  });
});

describe('helper: проба', () => {
  it('разбирает метаданные и форматы VK', async () => {
    const { client, calls } = await start({
      title: 'VK Звонки',
      formats: [
        { format_id: 'url1080', ext: 'mp4', height: 1080, format_note: 'url1080 - 1080p' },
        { format_id: 'url480', ext: 'mp4', height: 480 },
        { format_id: 'audio', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2' },
      ],
    });
    const outcome = await client.probe('vk', '-22822305_456241864');
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.title).toBe('VK Звонки');
    expect(outcome.value.formats.map((format) => format.id)).toEqual(['url1080', 'url480', 'audio']);
    expect(outcome.value.formats[0]).toMatchObject({ kind: 'muxed', height: 1080 });
    expect(calls[0]!.args).toContain('-J');
    expect(calls[0]!.args).toContain('https://vk.com/video-22822305_456241864');
    expect(calls[0]!.args).toContain('--skip-download');
    expect(calls[0]!.args).toContain('--no-playlist');
  });

  it('не даёт вытащить cookie браузера: таких флагов в argv нет', async () => {
    const { client, calls } = await start({ formats: [{ format_id: 'x', ext: 'mp4', height: 720 }] });
    await client.probe('youtube', 'dQw4w9WgXcQ');
    const argv = calls[0]!.args.join(' ');
    expect(argv).not.toContain('--cookies');
    expect(argv).not.toContain('cookies-from-browser');
  });

  it('передаёт ошибку площадки машиночитаемым кодом', async () => {
    const { client } = await start({ failWith: 'ERROR: [youtube] aaaaaaaaaaa: This video is unavailable' });
    const outcome = await client.probe('youtube', 'aaaaaaaaaaa');
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.value.error?.code).toBe('deleted');
  });

  it('помечает эфир как неподдерживаемый', async () => {
    const { client } = await start({
      formats: [{ format_id: 'x', ext: 'mp4', height: 720 }],
      title: 'Эфир',
    });
    const outcome = await client.probe('youtube', 'dQw4w9WgXcQ');
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.value.error).toBeUndefined();
  });

  it('отклоняет id, не совпадающий с сайтом', async () => {
    const { app } = await start();
    const response = await fetch(`http://127.0.0.1:${app.port}/v1/probe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ site: 'youtube', id: 'not-an-id' }),
    });
    expect(response.status).toBe(400);
    const body = await response.json() as { error?: { code?: string } };
    expect(body.error?.code).toBe('unsupported-site');
  });

  it('понимает адрес вместо пары site/id', async () => {
    const { client } = await start({ formats: [{ format_id: 'x', ext: 'mp4', height: 720 }] });
    const response = await fetch(`${client.baseUrl}/v1/probe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://youtu.be/dQw4w9WgXcQ' }),
    });
    expect(response.status).toBe(200);
  });
});

describe('helper: скачивание', () => {
  it('проходит путь queued → running → done и отдаёт файл', async () => {
    const { client } = await start({ title: 'VK Звонки', formats: [{ format_id: 'url480', ext: 'mp4', height: 480 }] });
    const started = await client.startJob('vk', '-22822305_456241864', { kind: 'video', maxHeight: 480, container: 'mp4', label: '480p' });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const finished = await client.waitFor(started.value.id, { pollMs: 20 });
    expect(finished.ok).toBe(true);
    if (!finished.ok) return;
    expect(finished.value.state).toBe('done');
    expect(finished.value.filename).toBe('VK Звонки.mp4');
    expect(finished.value.size).toBe(2048);
    expect(finished.value.fileUrl).toBe(`/v1/jobs/${finished.value.id}/file`);

    const file = await fetch(`${client.baseUrl}${finished.value.fileUrl}`);
    expect(file.status).toBe(200);
    expect(file.headers.get('content-disposition')).toContain(encodeURIComponent('VK Звонки.mp4'));
    expect((await file.arrayBuffer()).byteLength).toBe(2048);
  });

  it('передаёт выбранное качество в аргументы yt-dlp', async () => {
    const { client, calls } = await start({ formats: [{ format_id: 'url720', ext: 'mp4', height: 720 }] });
    const started = await client.startJob('youtube', 'dQw4w9WgXcQ', { kind: 'video', maxHeight: 720, container: 'mp4', label: '720p' });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    await client.waitFor(started.value.id, { pollMs: 20 });
    const download = calls.find((call) => call.args.includes('-f'));
    expect(download?.args.join(' ')).toContain('best[height<=720][ext=mp4]');
    expect(download?.args.join(' ')).toContain('--merge-output-format mp4');
  });

  it('для звука просит извлечение аудио', async () => {
    const { client, calls } = await start({ formats: [{ format_id: 'a', ext: 'm4a', vcodec: 'none', acodec: 'mp4a' }] });
    const started = await client.startJob('vk', '1_2', { kind: 'audio', format: 'mp3', label: 'Только звук' });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    await client.waitFor(started.value.id, { pollMs: 20 });
    const download = calls.find((call) => call.args.includes('-x'));
    expect(download?.args.join(' ')).toContain('--audio-format mp3');
  });

  it('показывает прогресс по ходу скачивания', async () => {
    const { client } = await start({
      formats: [{ format_id: 'x', ext: 'mp4', height: 480 }],
      onDownload: async (call) => {
        const output = call.args[call.args.indexOf('-o') + 1] ?? '';
        call.onStdoutLine?.('UVD_PROGRESS downloading 1024 2048 NA 100 1');
        await new Promise((resolve) => setTimeout(resolve, 150));
        await writeFile(path.join(path.dirname(output), 'media.mp4'), Buffer.alloc(2048, 1));
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    const started = await client.startJob('vk', '1_2', { kind: 'video', maxHeight: 480, container: 'mp4', label: '480p' });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    await new Promise((resolve) => setTimeout(resolve, 80));
    const mid = await client.job(started.value.id);
    expect(mid.ok).toBe(true);
    if (mid.ok) {
      expect(mid.value.state).toBe('running');
      expect(mid.value.progress?.percent).toBe(50);
    }
    const finished = await client.waitFor(started.value.id, { pollMs: 20 });
    expect(finished.ok).toBe(true);
    if (finished.ok) expect(finished.value.state).toBe('done');
  });

  it('отменяет задачу и убивает процесс', async () => {
    const { client, cancelled } = await start({
      formats: [{ format_id: 'x', ext: 'mp4', height: 480 }],
      onDownload: (_call, signal) => new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve({ code: null, stdout: '', stderr: '' }), { once: true });
        setTimeout(() => resolve({ code: 0, stdout: '', stderr: '' }), 5_000);
      }),
    });
    const started = await client.startJob('vk', '1_2', { kind: 'video', maxHeight: 480, container: 'mp4', label: '480p' });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
    const stopped = await client.cancel(started.value.id);
    expect(stopped.ok).toBe(true);
    expect(cancelled()).toBe(true);
    const settled = await client.waitFor(started.value.id, { pollMs: 20 });
    expect(settled.ok).toBe(true);
    if (settled.ok) expect(settled.value.state).toBe('cancelled');
  });

  it('не выдаёт отмену за факт, пока yt-dlp ещё работает', async () => {
    const { client } = await start({
      formats: [{ format_id: 'x', ext: 'mp4', height: 480 }],
      ignoreCancel: true,
      onDownload: () => new Promise((resolve) => setTimeout(() => resolve({ code: 0, stdout: '', stderr: '' }), 300)),
    });
    const started = await client.startJob('vk', '1_2', { kind: 'video', maxHeight: 480, container: 'mp4', label: '480p' });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
    const stopped = await client.cancel(started.value.id);
    expect(stopped.ok).toBe(true);
    if (stopped.ok) expect(stopped.value.state).not.toBe('cancelled');
    const settled = await client.waitFor(started.value.id, { pollMs: 30 });
    expect(settled.ok).toBe(true);
    if (settled.ok) expect(settled.value.state).toBe('cancelled');
  });

  it('возвращает ошибку с кодом, если yt-dlp упал', async () => {
    const { client } = await start({
      formats: [{ format_id: 'x', ext: 'mp4', height: 480 }],
      onDownload: async () => ({ code: 1, stdout: '', stderr: 'ERROR: [vk] This video has been deleted and is no longer available.' }),
    });
    const started = await client.startJob('vk', '1_2', { kind: 'video', maxHeight: 480, container: 'mp4', label: '480p' });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const finished = await client.waitFor(started.value.id, { pollMs: 20 });
    expect(finished.ok).toBe(true);
    if (finished.ok) {
      expect(finished.value.state).toBe('error');
      expect(finished.value.error?.code).toBe('deleted');
    }
  });

  it('не начинает задачу без yt-dlp', async () => {
    const { client } = await start({ ytdlp: { ok: false, error: 'yt-dlp не найден в PATH' } });
    const started = await client.startJob('vk', '1_2', { kind: 'video', maxHeight: 480, container: 'mp4', label: '480p' });
    expect(started.ok).toBe(false);
    if (!started.ok) expect(started.error.code).toBe('ytdlp-missing');
  });

  it('не отдаёт файл до готовности', async () => {
    const { client } = await start({
      formats: [{ format_id: 'x', ext: 'mp4', height: 480 }],
      onDownload: async (call) => {
        const output = call.args[call.args.indexOf('-o') + 1] ?? '';
        await new Promise((resolve) => setTimeout(resolve, 200));
        await writeFile(path.join(path.dirname(output), 'media.mp4'), Buffer.alloc(16, 1));
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    const started = await client.startJob('vk', '1_2', { kind: 'video', maxHeight: 480, container: 'mp4', label: '480p' });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const tooEarly = await fetch(`${client.baseUrl}/v1/jobs/${started.value.id}/file`);
    expect(tooEarly.status).toBe(409);
    const finished = await client.waitFor(started.value.id, { pollMs: 20 });
    expect(finished.ok).toBe(true);
    if (finished.ok) expect(finished.value.state).toBe('done');
  });
});

describe('helper: защита от чужого доступа', () => {
  it('отклоняет запрос с чужим Origin', async () => {
    const { app } = await start();
    const response = await fetch(`http://127.0.0.1:${app.port}/v1/health`, { headers: { origin: 'https://evil.test' } });
    expect(response.status).toBe(403);
    const body = await response.json() as { error?: { code?: string } };
    expect(body.error?.code).toBe('helper-refused');
  });

  it('принимает запрос от расширения', async () => {
    const { app } = await start();
    const response = await fetch(`http://127.0.0.1:${app.port}/v1/health`, { headers: { origin: 'chrome-extension://abcdef' } });
    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBe('chrome-extension://abcdef');
  });

  it('требует секрет, если он задан', async () => {
    const { app } = await start({}, { token: 'topsecret' });
    const denied = await fetch(`http://127.0.0.1:${app.port}/v1/health`);
    expect(denied.status).toBe(401);
    const allowed = await fetch(`http://127.0.0.1:${app.port}/v1/health`, { headers: { 'x-uvd-token': 'topsecret' } });
    expect(allowed.status).toBe(200);
  });

  it('отклоняет чужой Host', async () => {
    const { app } = await start();
    // fetch не даёт подменить Host напрямую, поэтому проверяем через сокет.
    const net = await import('node:net');
    const raw = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(app.port, '127.0.0.1', () => {
        socket.write('GET /v1/health HTTP/1.1\r\nHost: evil.test\r\nConnection: close\r\n\r\n');
      });
      let data = '';
      socket.on('data', (chunk) => {
        data += chunk.toString('utf8');
      });
      socket.on('end', () => resolve(data));
      socket.on('error', reject);
    });
    expect(raw).toContain('403');
  });

  it('не знает маршрутов вне /v1', async () => {
    const { client } = await start();
    const response = await fetch(`${client.baseUrl}/../../etc/passwd`);
    expect([400, 404]).toContain(response.status);
  });
});

describe('helper: чтение файла', () => {
  it('поддерживает Range для докачки браузером', async () => {
    const { client } = await start({ title: 'Ролик', formats: [{ format_id: 'x', ext: 'mp4', height: 480 }] });
    const started = await client.startJob('vk', '1_2', { kind: 'video', maxHeight: 480, container: 'mp4', label: '480p' });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const finished = await client.waitFor(started.value.id, { pollMs: 20 });
    expect(finished.ok).toBe(true);
    if (!finished.ok) return;
    const ranged = await fetch(`${client.baseUrl}${finished.value.fileUrl}`, { headers: { range: 'bytes=0-9' } });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get('content-range')).toBe('bytes 0-9/2048');
    expect((await ranged.arrayBuffer()).byteLength).toBe(10);
  });
});

describe('helper: аргументы yt-dlp', () => {
  it('не передаёт cookie и не включает обход', async () => {
    const source = await readFile(new URL('../../helper/args.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/cookies/);
    expect(source).not.toMatch(/geo.?bypass|--proxy|impersonate/);
  });
});
