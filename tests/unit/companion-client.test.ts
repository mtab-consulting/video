import { describe, expect, it } from 'vitest';
import { CompanionClient, networkError } from '../../extension/src/common/companion-client';

const healthy = {
  ok: true,
  version: '0.1.0',
  protocolVersion: 1,
  ytdlp: { ok: true, version: '2026.11.23', path: 'yt-dlp' },
  ffmpeg: { ok: true, path: 'ffmpeg' },
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function routed(routes: Record<string, Response | (() => Response)>): typeof fetch {
  return async (input) => {
    const url = new URL(String(input));
    const key = `${url.pathname}`;
    const route = routes[key];
    if (!route) return new Response('not found', { status: 404 });
    return typeof route === 'function' ? route() : route.clone();
  };
}

describe('клиент helper\'а: health', () => {
  it('принимает здоровый ответ и нормализует адрес', async () => {
    const client = new CompanionClient({ baseUrl: 'http://127.0.0.1:8791/', fetchImpl: routed({ '/v1/health': json(healthy) }) });
    expect(client.baseUrl).toBe('http://127.0.0.1:8791');
    const outcome = await client.health();
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.value.ytdlp.version).toBe('2026.11.23');
  });

  it('сообщает о несовпадении протокола', async () => {
    const client = new CompanionClient({
      baseUrl: 'http://127.0.0.1:8791',
      fetchImpl: routed({ '/v1/health': json({ ...healthy, protocolVersion: 2 }) }),
    });
    const outcome = await client.health();
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.code).toBe('helper-version');
  });

  it('сообщает о недоступном helper\'е, а не молчит', async () => {
    const client = new CompanionClient({
      baseUrl: 'http://127.0.0.1:8791',
      fetchImpl: async () => {
        throw new TypeError('Failed to fetch');
      },
    });
    const outcome = await client.health();
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('helper-unreachable');
      expect(outcome.error.detail).toContain('127.0.0.1:8791');
    }
  });

  it('не принимает ответ, который не похож на health', async () => {
    const client = new CompanionClient({ baseUrl: 'http://127.0.0.1:8791', fetchImpl: routed({ '/v1/health': json({ hello: 'world' }) }) });
    const outcome = await client.health();
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.code).toBe('helper-refused');
  });
});

describe('клиент helper\'а: проба', () => {
  it('отдаёт форматы и метаданные', async () => {
    const client = new CompanionClient({
      baseUrl: 'http://127.0.0.1:8791',
      fetchImpl: routed({
        '/v1/probe': json({
          title: 'Ролик',
          durationSec: 20,
          uploader: 'Автор',
          formats: [
            { id: 'url480', ext: 'mp4', height: 480 },
            { id: 'audio', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2' },
            { id: 'broken' },
          ],
        }),
      }),
    });
    const outcome = await client.probe('vk', '-1_2');
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.value.title).toBe('Ролик');
      expect(outcome.value.formats.map((format) => format.id)).toEqual(['url480', 'audio']);
      expect(outcome.value.formats[0]).toMatchObject({ kind: 'muxed', height: 480 });
    }
  });

  it('передаёт ошибку площадки вместе с пустым списком качеств', async () => {
    const client = new CompanionClient({
      baseUrl: 'http://127.0.0.1:8791',
      fetchImpl: routed({ '/v1/probe': json({ formats: [], error: { code: 'private', detail: 'This video is private' } }) }),
    });
    const outcome = await client.probe('youtube', 'dQw4w9WgXcQ');
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.value.error).toMatchObject({ code: 'private' });
  });

  it('превращает отказ HTTP в код ошибки', async () => {
    const client = new CompanionClient({
      baseUrl: 'http://127.0.0.1:8791',
      fetchImpl: routed({ '/v1/probe': json({ error: { code: 'ytdlp-missing' } }, 503) }),
    });
    const outcome = await client.probe('vk', '1_2');
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.code).toBe('ytdlp-missing');
  });
});

describe('клиент helper\'а: задачи', () => {
  it('создаёт задачу и опрашивает прогресс до завершения', async () => {
    let polls = 0;
    const client = new CompanionClient({
      baseUrl: 'http://127.0.0.1:8791',
      fetchImpl: async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path === '/v1/jobs' && init?.method === 'POST') {
          return json({ id: 'job_1', state: 'queued' }, 202);
        }
        if (path === '/v1/jobs/job_1') {
          polls += 1;
          if (polls < 3) return json({ id: 'job_1', state: 'running', progress: { phase: 'download', downloadedBytes: polls * 100, totalBytes: 300, percent: polls * 33 } });
          return json({ id: 'job_1', state: 'done', filename: 'a.mp4', size: 300, fileUrl: '/v1/jobs/job_1/file' });
        }
        return new Response('nope', { status: 404 });
      },
    });
    const started = await client.startJob('vk', '1_2', { kind: 'video', maxHeight: 480, container: 'mp4', label: '480p' });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const seen: number[] = [];
    const finished = await client.waitFor(started.value.id, { pollMs: 1, onUpdate: (job) => seen.push(job.progress?.percent ?? 0) });
    expect(finished.ok).toBe(true);
    if (finished.ok) expect(finished.value.state).toBe('done');
    expect(seen).toContain(33);
  });

  it('передаёт отмену на helper и возвращает состояние', async () => {
    let cancelled = false;
    const client = new CompanionClient({
      baseUrl: 'http://127.0.0.1:8791',
      fetchImpl: async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path === '/v1/jobs/job_9/cancel' && init?.method === 'POST') {
          cancelled = true;
          return json({ id: 'job_9', state: 'cancelled', error: { code: 'cancelled' } });
        }
        return new Response('nope', { status: 404 });
      },
    });
    const outcome = await client.cancel('job_9');
    expect(cancelled).toBe(true);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.value.state).toBe('cancelled');
  });

  it('прерывает ожидание по сигналу и не врёт про завершение', async () => {
    const controller = new AbortController();
    const client = new CompanionClient({
      baseUrl: 'http://127.0.0.1:8791',
      fetchImpl: async (input) => {
        const path = new URL(String(input)).pathname;
        if (path === '/v1/jobs/job_7') return json({ id: 'job_7', state: 'running' });
        return new Response('nope', { status: 404 });
      },
    });
    setTimeout(() => controller.abort(), 5);
    const outcome = await client.waitFor('job_7', { pollMs: 50, signal: controller.signal });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.code).toBe('cancelled');
  });

  it('строит fileUrl только на собственном адресе', () => {
    const client = new CompanionClient({ baseUrl: 'http://127.0.0.1:9000', fetchImpl: fetch });
    expect(client.fileUrl('job_1')).toBe('http://127.0.0.1:9000/v1/jobs/job_1/file');
    expect(client.fileUrl('a/b')).toBe('http://127.0.0.1:9000/v1/jobs/a%2Fb/file');
  });

  it('шлёт секрет helper\'а в X-UVD-Token', async () => {
    let seen: string | null = null;
    const client = new CompanionClient({
      baseUrl: 'http://127.0.0.1:8791',
      token: 'secret',
      fetchImpl: async (_input, init) => {
        seen = new Headers(init?.headers).get('x-uvd-token');
        return json(healthy);
      },
    });
    await client.health();
    expect(seen).toBe('secret');
  });

  it('не отправляет куки и не идёт по редиректу', async () => {
    let init: RequestInit | undefined;
    const client = new CompanionClient({
      baseUrl: 'http://127.0.0.1:8791',
      fetchImpl: async (_input, options) => {
        init = options;
        return json(healthy);
      },
    });
    await client.health();
    expect(init?.credentials).toBe('omit');
    expect(init?.redirect).toBe('error');
    expect(init?.cache).toBe('no-store');
  });
});

describe('сетевые ошибки', () => {
  it('переводит таймаут в понятную причину', () => {
    const error = networkError(new DOMException('The operation was aborted.', 'AbortError'), 'http://127.0.0.1:8791');
    expect(error.code).toBe('helper-unreachable');
    expect(error.detail).toContain('за отведённое время');
  });
});
