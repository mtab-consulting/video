import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleSlow, isSlowRoute } from './slow-source';
import { handleFlaky, isFlakyRoute } from './flaky-source';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
let liveSequence = 20;
const liveFetches = new Map<number, number>();
/**
 * Живой HLS с ротацией окна: каждый запрос плейлиста сдвигает окно на один
 * сегмент, а на третьем запросе добавляет EXT-X-DISCONTINUITY. Это ровно тот
 * случай, который должна выдержать запись: `EXT-X-MEDIA-SEQUENCE` меняется,
 * сегменты повторяются, непрерывность рвётся.
 */
let rotatingReads = 0;
const rotatingFetches = new Map<number, number>();
const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.vtt': 'text/vtt; charset=utf-8',
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.mpd': 'application/dash+xml',
  '.ts': 'video/mp2t',
  '.m4s': 'video/iso.segment',
  '.png': 'image/png',
};

export type FixtureServer = {
  port: number;
  baseUrl: string;
  close: () => Promise<void>;
};

export function startFixtureServer(port = 0): Promise<FixtureServer> {
  const server = createServer((req, res) => handle(req, res));
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      const actual = typeof address === 'object' && address ? address.port : port;
      const v6 = createServer((req, res) => handle(req, res));
      v6.once('error', () => undefined);
      v6.listen(actual, '::1', () => undefined);
      resolve({
        port: actual,
        baseUrl: `http://127.0.0.1:${actual}`,
        close: () => closeAll(server, v6),
      });
    });
  });
}

function closeAll(server: Server, v6: Server): Promise<void> {
  return Promise.all([
    new Promise<void>((resolve) => server.close(() => resolve())),
    new Promise<void>((resolve) => v6.close(() => resolve())),
  ]).then(() => undefined);
}

function handle(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    res.end('Метод не поддерживается');
    return;
  }
  if (url.pathname === '/health') {
    respondText(req, res, 200, 'ok', 'text/plain; charset=utf-8');
    return;
  }
  if (isSlowRoute(url.pathname)) {
    handleSlow(req, res, url);
    return;
  }
  if (isFlakyRoute(url.pathname)) {
    handleFlaky(req, res, url);
    return;
  }
  if (url.pathname === '/media/protected.mp4') {
    res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8', 'WWW-Authenticate': 'Bearer realm="fixture"', 'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : 'unauthorized');
    return;
  }
  if (url.pathname === '/media/forbidden.mp4') {
    respondText(req, res, 403, 'forbidden', 'text/plain; charset=utf-8');
    return;
  }
  if (url.pathname === '/media/expired.mp4') {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Link-Expired': 'true', 'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : 'expired');
    return;
  }
  if (url.pathname === '/media/missing.mp4') {
    respondText(req, res, 404, 'missing', 'text/plain; charset=utf-8');
    return;
  }
  if (url.pathname === '/media/html-trap.mp4') {
    respondText(req, res, 200, '<!doctype html><html><title>не видео</title></html>', 'text/html; charset=utf-8');
    return;
  }
  if (url.pathname.startsWith('/media/hls-signed') || (url.pathname.startsWith('/media/hls-vod-seg') && url.searchParams.has('token'))) {
    if (url.searchParams.get('token') !== 'keepme') {
      respondText(req, res, 403, 'forbidden', 'text/plain; charset=utf-8');
      return;
    }
  }
  if (url.pathname === '/media/clip') {
    serveFile(req, res, path.join(root, 'media/sample.mp4'), 'video/mp4');
    return;
  }
  if (url.pathname === '/api/sources.json') {
    respondText(req, res, 200, JSON.stringify({ sources: [{ file: '/media/from-fetch.m3u8?token=keepme' }] }), 'application/json; charset=utf-8');
    return;
  }
  if (url.pathname === '/api/xhr-sources.json') {
    respondText(req, res, 200, JSON.stringify({ player: { file: '/media/from-xhr.m3u8' } }), 'application/json; charset=utf-8');
    return;
  }
  if (url.pathname === '/media/live-reset') {
    liveSequence = 20;
    liveFetches.clear();
    rotatingReads = 0;
    rotatingFetches.clear();
    respondText(req, res, 200, 'ok', 'text/plain; charset=utf-8');
    return;
  }
  if (url.pathname === '/media/live-stats') {
    respondText(req, res, 200, JSON.stringify(Object.fromEntries(liveFetches)), 'application/json; charset=utf-8');
    return;
  }
  if (url.pathname === '/media/live-rotate-stats') {
    respondText(req, res, 200, JSON.stringify({
      reads: rotatingReads,
      segments: Object.fromEntries(rotatingFetches),
    }), 'application/json; charset=utf-8');
    return;
  }
  if (url.pathname === '/media/live-rotate.m3u8') {
    // Окно из трёх сегментов сдвигается на один за чтение: старые сегменты
    // уходят, новые приходят. На четвёртом чтении — смена непрерывности.
    const start = 100 + Math.min(rotatingReads, 12);
    rotatingReads += 1;
    const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:1', `#EXT-X-MEDIA-SEQUENCE:${start}`];
    if (rotatingReads >= 4) lines.push(`#EXT-X-DISCONTINUITY-SEQUENCE:1`);
    for (let index = 0; index < 3; index += 1) {
      if (index === 1 && rotatingReads >= 4) lines.push('#EXT-X-DISCONTINUITY');
      lines.push('#EXTINF:1.0,', `/media/live-rotate/seg-${start + index}.ts`);
    }
    respondText(req, res, 200, lines.join('\n'), 'application/vnd.apple.mpegurl');
    return;
  }
  const rotatingSegment = /^\/media\/live-rotate\/seg-(\d+)\.ts$/.exec(url.pathname);
  if (rotatingSegment) {
    const sequence = Number(rotatingSegment[1]);
    rotatingFetches.set(sequence, (rotatingFetches.get(sequence) ?? 0) + 1);
    serveFile(req, res, path.join(root, 'media/hls-vod-seg-0.ts'), 'video/mp2t');
    return;
  }
  if (url.pathname === '/media/live.m3u8') {
    const start = liveSequence;
    liveSequence += 1;
    const lines = ['#EXTM3U', '#EXT-X-TARGETDURATION:2', `#EXT-X-MEDIA-SEQUENCE:${start}`];
    for (let index = 0; index < 3; index += 1) lines.push('#EXTINF:2.0,', `/media/live/seg-${start + index}.ts`);
    respondText(req, res, 200, lines.join('\n'), 'application/vnd.apple.mpegurl');
    return;
  }
  const liveSegment = /^\/media\/live\/seg-(\d+)\.ts$/.exec(url.pathname);
  if (liveSegment) {
    const sequence = Number(liveSegment[1]);
    liveFetches.set(sequence, (liveFetches.get(sequence) ?? 0) + 1);
    serveFile(req, res, path.join(root, 'media/hls-vod-seg-0.ts'), 'video/mp2t');
    return;
  }
  if (url.pathname === '/media/stream') {
    respondText(req, res, 200, '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\n/media/from-fetch.m3u8\n', 'application/vnd.apple.mpegurl');
    return;
  }
  if (url.pathname === '/media/redirect-cdn') {
    const host = req.headers.host || '127.0.0.1';
    const port = host.includes(':') ? host.slice(host.lastIndexOf(':') + 1) : '80';
    res.writeHead(302, { Location: `http://localhost:${port}/media/sample.mp4`, 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  const playlist = playlistBody(url.pathname);
  if (playlist) {
    respondText(req, res, 200, playlist, 'application/vnd.apple.mpegurl');
    return;
  }
  if (/^\/media\/hls\/[ab]\/seg-\d+\.ts$/.test(url.pathname)) {
    respondText(req, res, 200, 'segment', 'video/mp2t');
    return;
  }
  const file = safeFile(url.pathname);
  if (!file) {
    respondText(req, res, 404, 'not found', 'text/plain; charset=utf-8');
    return;
  }
  const ext = path.extname(file).toLowerCase();
  serveFile(req, res, file, types[ext] || 'application/octet-stream');
}

function playlistBody(pathname: string): string | null {
  if (pathname === '/media/master.m3u8') {
    return [
      '#EXTM3U',
      '#EXT-X-VERSION:6',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Русский",LANGUAGE="ru",DEFAULT=YES,URI="audio.m3u8?sig=1"',
      '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.42e01e,mp4a.40.2",AUDIO="audio"',
      'low.m3u8?token=keepme',
      '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="audio"',
      'hi.m3u8?token=keepme',
      '',
    ].join('\n');
  }
  if (pathname === '/media/from-fetch.m3u8' || pathname === '/media/from-xhr.m3u8') {
    return '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\n/media/sample.ts\n#EXT-X-ENDLIST\n';
  }
  if (pathname === '/media/drm.m3u8') {
    return '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://drm",KEYFORMAT="com.apple.streamingkeydelivery"\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720\nvideo.m3u8\n';
  }
  if (pathname === '/media/hls/a/index.m3u8' || pathname === '/media/hls/b/index.m3u8') {
    return '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1.0,\nseg-0.ts\n#EXT-X-ENDLIST\n';
  }
  return null;
}

function safeFile(pathname: string): string | null {
  const relative = pathname.replace(/^\/+/, '');
  if (relative.startsWith('pages/')) {
    const file = path.resolve(root, relative);
    return file.startsWith(path.join(root, 'pages') + path.sep) && existsSync(file) ? file : null;
  }
  if (relative.startsWith('media/')) {
    const file = path.resolve(root, relative);
    return file.startsWith(path.join(root, 'media') + path.sep) && existsSync(file) ? file : null;
  }
  return null;
}

function respondText(req: IncomingMessage, res: ServerResponse, status: number, body: string, type: string): void {
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function serveFile(req: IncomingMessage, res: ServerResponse, file: string, contentType: string): void {
  if (!existsSync(file)) {
    respondText(req, res, 404, 'missing file', 'text/plain; charset=utf-8');
    return;
  }
  const size = statSync(file).size;
  const range = req.headers.range;
  if (range) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(range);
    if (!match) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      res.end();
      return;
    }
    const start = Number(match[1]);
    const end = match[2] ? Math.min(Number(match[2]), size - 1) : Math.min(start + 1024 * 1024 - 1, size - 1);
    if (start >= size || start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      'Content-Type': contentType,
      'Content-Length': end - start + 1,
      'Content-Range': `bytes ${start}-${end}/${size}`,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    createReadStream(file, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': size,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  createReadStream(file).pipe(res);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 4173);
  const server = await startFixtureServer(port);
  console.log(`Фикстуры: ${server.baseUrl}`);
}
