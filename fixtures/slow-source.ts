import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * Синтетический «медленный» источник для замеров скорости.
 *
 * Зачем он нужен: на localhost сеть мгновенная, и параллельность ничего не
 * показывает. Здесь у каждого запроса есть задержка до первого байта, а у
 * каждого соединения — свой потолок скорости. Это модель реального CDN:
 * одно соединение упирается в RTT и в лимит на поток, а не в полосу канала.
 *
 * Параметры запроса:
 * - `size` — размер файла в байтах;
 * - `latency` — задержка до заголовков и до каждого байта, мс;
 * - `rate` — байт в секунду на одно соединение (0 — без ограничения);
 * - `ranges=0` — сервер не понимает `Range` и не отдаёт `Accept-Ranges`.
 *
 * `/slow/stats` возвращает счётчики: сколько запросов, сколько байт, какая
 * была пиковая одновременность. `/slow/reset` их обнуляет.
 */

export type SlowStats = {
  requests: number;
  ranged: number;
  full: number;
  bytes: number;
  peakConcurrent: number;
  active: number;
};

const state: SlowStats = { requests: 0, ranged: 0, full: 0, bytes: 0, peakConcurrent: 0, active: 0 };
let body: Uint8Array | undefined;
let bodySize = 0;

const DEFAULT_SIZE = 24 * 1024 * 1024;
const DEFAULT_LATENCY = 50;
const CHUNK = 32 * 1024;

/** Детерминированное содержимое: файл не сжимается и одинаков между прогонами. */
export function content(size: number): Uint8Array {
  if (body && bodySize === size) return body;
  const next = new Uint8Array(size);
  let seed = 0x2545f491;
  for (let index = 0; index < size; index += 1) {
    seed = (seed * 1103515245 + 12345) >>> 0;
    next[index] = seed >>> 24;
  }
  body = next;
  bodySize = size;
  return next;
}

export function slowStats(): SlowStats {
  return { ...state };
}

export function resetSlowStats(): void {
  state.requests = 0;
  state.ranged = 0;
  state.full = 0;
  state.bytes = 0;
  state.peakConcurrent = 0;
  state.active = 0;
}

export function isSlowRoute(pathname: string): boolean {
  return pathname === '/slow/stats' || pathname === '/slow/reset' || pathname.startsWith('/slow/');
}

export function handleSlow(req: IncomingMessage, res: ServerResponse, url: URL): void {
  if (url.pathname === '/slow/stats') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : JSON.stringify(slowStats()));
    return;
  }
  if (url.pathname === '/slow/reset') {
    resetSlowStats();
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : 'ok');
    return;
  }

  const latency = numberParam(url, 'latency', DEFAULT_LATENCY);
  const rate = numberParam(url, 'rate', 0);
  const ranges = url.searchParams.get('ranges') !== '0';

  if (url.pathname === '/slow/hls/index.m3u8') {
    const count = Math.max(1, Math.min(200, numberParam(url, 'segments', 40)));
    const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:1'];
    for (let index = 0; index < count; index += 1) {
      lines.push('#EXTINF:1.0,');
      lines.push(`/slow/hls/seg-${index}.ts?size=${numberParam(url, 'segSize', 262144)}&latency=${latency}&rate=${rate}&ranges=${ranges ? 1 : 0}`);
    }
    lines.push('#EXT-X-ENDLIST');
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : lines.join('\n'));
    }, latency);
    return;
  }

  const fileSize = numberParam(url, 'size', DEFAULT_SIZE);
  serveSlow(req, res, {
    size: Math.max(1, fileSize),
    latency,
    rate,
    ranges,
    hideTotal: url.searchParams.get('total') === '0',
  });
}

type SlowOptions = { size: number; latency: number; rate: number; ranges: boolean; hideTotal: boolean };

function serveSlow(req: IncomingMessage, res: ServerResponse, options: SlowOptions): void {
  state.requests += 1;
  state.active += 1;
  state.peakConcurrent = Math.max(state.peakConcurrent, state.active);
  let done = false;
  const finish = (): void => {
    if (done) return;
    done = true;
    state.active = Math.max(0, state.active - 1);
  };
  res.on('close', finish);
  res.on('finish', finish);

  const data = content(options.size);
  const requested = options.ranges && req.headers.range ? req.headers.range.trim() : undefined;
  const range = options.ranges ? parseRange(req.headers.range, data.byteLength) : undefined;
  if (requested && !range) {
    // Корректное поведение: «дальше файла нет» — это 416, а не полный файл.
    res.writeHead(416, { 'Content-Range': `bytes */${data.byteLength}`, 'Cache-Control': 'no-store' });
    res.end();
    finish();
    return;
  }
  const ranged = Boolean(range);
  if (ranged) state.ranged += 1;
  else state.full += 1;

  const start = range?.start ?? 0;
  const end = range?.end ?? data.byteLength - 1;
  const length = end - start + 1;

  const headers: Record<string, string | number> = {
    'Content-Type': 'video/mp4',
    'Content-Length': length,
    'Cache-Control': 'no-store',
  };
  if (options.ranges) headers['Accept-Ranges'] = 'bytes';
  if (ranged) {
    headers['Content-Range'] = options.hideTotal
      ? `bytes ${start}-${end}/*`
      : `bytes ${start}-${end}/${data.byteLength}`;
  }

  const head = (): void => {
    res.writeHead(ranged ? 206 : 200, headers);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    void pump();
  };

  const pump = async (): Promise<void> => {
    let sent = 0;
    const startedAt = Date.now();
    try {
      while (sent < length) {
        if (res.destroyed) return;
        const piece = data.subarray(start + sent, start + Math.min(sent + CHUNK, length));
        sent += piece.byteLength;
        if (!res.write(piece)) {
          await new Promise<void>((resolve) => res.once('drain', resolve));
        }
        state.bytes += piece.byteLength;
        if (options.rate > 0) {
          // Держим средний темп на соединение: ровно то, что видно на CDN.
          const due = startedAt + (sent / options.rate) * 1000;
          const waitFor = due - Date.now();
          if (waitFor > 0) await new Promise((resolve) => setTimeout(resolve, waitFor));
        } else if (options.latency > 0) {
          await new Promise((resolve) => setTimeout(resolve, options.latency));
        }
      }
      res.end();
    } catch {
      finish();
    }
  };

  if (options.latency > 0) setTimeout(head, options.latency);
  else head();
}

function parseRange(value: string | undefined, size: number): { start: number; end: number } | undefined {
  if (!value) return undefined;
  const match = /^bytes=(\d+)-(\d*)$/.exec(value.trim());
  if (!match) return undefined;
  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (!Number.isFinite(start) || start >= size || start > end) return undefined;
  return { start, end };
}

function numberParam(url: URL, name: string, fallback: number): number {
  const raw = url.searchParams.get(name);
  if (raw == null) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}
