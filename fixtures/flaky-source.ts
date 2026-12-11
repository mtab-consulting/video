import type { IncomingMessage, ServerResponse } from 'node:http';
import { content } from './slow-source';

/**
 * Источник, который рвёт соединения: модель того, что видит Firefox, когда
 * CDN закрывает сокет, сеть меняется после сна или сервер отказывает без
 * CORS-заголовков. Любой из этих случаев `fetch` отдаёт как
 * «NetworkError when attempting to fetch resource.».
 *
 * Параметры `/flaky/file.mp4`:
 * - `id` — свой счётчик запросов, чтобы тесты не мешали друг другу;
 * - `size` — размер файла;
 * - `cut=2,3` — эти по счёту запросы отдают половину тела и рвут сокет;
 * - `drop=2` — эти запросы рвут сокет до заголовков;
 * - `refuseFrom=N&status=403` — начиная с N-го запроса сервер отказывает,
 *   без CORS-заголовков, как CDN на просроченную подпись;
 * - `cors=star` — `Access-Control-Allow-Origin: *` на обычных ответах.
 *
 * `/flaky/stats?id=…` — сколько было запросов, обрывов и отказов.
 */

type FlakyStats = { requests: number; cuts: number; drops: number; refused: number; ranges: string[] };

const stats = new Map<string, FlakyStats>();

function statsFor(id: string): FlakyStats {
  let entry = stats.get(id);
  if (!entry) {
    entry = { requests: 0, cuts: 0, drops: 0, refused: 0, ranges: [] };
    stats.set(id, entry);
  }
  return entry;
}

export function isFlakyRoute(pathname: string): boolean {
  return pathname.startsWith('/flaky/');
}

export function handleFlaky(req: IncomingMessage, res: ServerResponse, url: URL): void {
  const id = url.searchParams.get('id') || 'default';
  if (url.pathname === '/flaky/stats') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(statsFor(id)));
    return;
  }
  if (url.pathname !== '/flaky/file.mp4') {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
    return;
  }
  const entry = statsFor(id);
  entry.requests += 1;
  const number = entry.requests;
  entry.ranges.push(req.headers.range || '');
  const list = (name: string): number[] => (url.searchParams.get(name) || '').split(',').filter(Boolean).map(Number);
  const cors: Record<string, string> = url.searchParams.get('cors') === 'star'
    ? { 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges' }
    : {};

  if (list('drop').includes(number)) {
    entry.drops += 1;
    req.socket.destroy();
    return;
  }
  const refuseFrom = Number(url.searchParams.get('refuseFrom') || 0);
  if (refuseFrom > 0 && number >= refuseFrom) {
    entry.refused += 1;
    const status = Number(url.searchParams.get('status') || 403);
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : 'refused');
    return;
  }

  const size = Math.max(1024, Number(url.searchParams.get('size') || 1024 * 1024));
  const data = content(size);
  const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
  const start = match ? Number(match[1]) : 0;
  const end = match && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (match && start >= size) {
    res.writeHead(416, { 'Content-Range': `bytes */${size}`, ...cors });
    res.end();
    return;
  }
  const headers: Record<string, string | number> = {
    'Content-Type': 'video/mp4',
    'Content-Length': end - start + 1,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    ...cors,
  };
  if (match) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  res.writeHead(match ? 206 : 200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const body = data.subarray(start, end + 1);
  if (list('cut').includes(number)) {
    entry.cuts += 1;
    res.write(body.subarray(0, Math.floor(body.byteLength / 2)), () => {
      setTimeout(() => req.socket.destroy(), 20);
    });
    return;
  }
  res.end(body);
}
