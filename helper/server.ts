import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createReadStream } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  COMPANION_PROTOCOL_VERSION,
  type CompanionError,
  type CompanionFormat,
  type CompanionHealth,
  type ImportSite,
  type QualityChoice,
  type RemoteJob,
  classifyYtdlpError,
  detectSiteImport,
  normalizeFormat,
  parseChoiceToken,
  parsePostprocessLine,
  parseProgressLine,
  siteFilename,
} from '../extension/src/common/site-import';
import { TITLE_FILE_NAME, downloadArgs, probeArgs } from './args';
import type { YtdlpRunner } from './types';

export const COMPANION_VERSION = '0.1.0';
export const DEFAULT_PORT = 8791;
const PROBE_TIMEOUT_MS = 60_000;
const MAX_JOBS = 40;
const MAX_BODY_BYTES = 64 * 1024;

export type CompanionOptions = {
  runner: YtdlpRunner;
  /** Путь к ffmpeg для склейки дорожек; undefined — положиться на PATH. */
  ffmpegBinary?: string;
  /** Общий секрет: если задан, обязателен в заголовке `X-UVD-Token`. */
  token?: string;
  /** Разрешённые Origin расширения. Пустой список — принимать `chrome|moz-extension://` и отсутствие Origin. */
  tempRoot?: string;
  port?: number;
};

export type CompanionServer = {
  server: Server;
  port: number;
  close: () => Promise<void>;
};

type InternalJob = {
  public: RemoteJob;
  site: ImportSite;
  videoId: string;
  choice: QualityChoice;
  dir?: string;
  cancelled: boolean;
  filePath?: string;
  cancelProcess?: () => void;
};

type JobStore = {
  jobs: Map<string, InternalJob>;
  queue: string[];
  running: boolean;
};

export async function startCompanion(options: CompanionOptions): Promise<CompanionServer> {
  const store: JobStore = { jobs: new Map(), queue: [], running: false };
  if (!options.ffmpegBinary) options.ffmpegBinary = process.env.UVD_FFMPEG || undefined;
  const app = new CompanionApp(options, store);
  const server = createServer((req, res) => {
    void app.handle(req, res).catch((error: unknown) => {
      app.sendJson(res, 500, { error: { code: 'unknown', detail: error instanceof Error ? error.message : String(error) } });
    });
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? DEFAULT_PORT, '127.0.0.1', () => {
      const address = server.address();
      resolve(typeof address === 'object' && address ? address.port : (options.port ?? DEFAULT_PORT));
    });
  });
  return {
    server,
    port,
    close: async () => {
      await app.shutdown();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

class CompanionApp {
  private readonly runner: YtdlpRunner;
  private readonly token: string | undefined;
  private readonly tempRoot: string | undefined;
  private readonly store: JobStore;
  private readonly ffmpegBinary: string | undefined;
  /** Origin расширения текущего запроса: нужен для CORS-заголовка в ответе. */
  private corsOrigin: string | undefined;

  constructor(options: CompanionOptions, store: JobStore) {
    this.runner = options.runner;
    this.token = options.token?.trim() || undefined;
    this.tempRoot = options.tempRoot;
    this.ffmpegBinary = options.ffmpegBinary;
    this.store = store;
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isLocalHost(req.headers.host)) {
      this.sendJson(res, 403, { error: { code: 'helper-refused', detail: 'Неверный заголовок Host.' } });
      return;
    }
    const origin = req.headers.origin;
    this.corsOrigin = typeof origin === 'string' && isExtensionOrigin(origin) ? origin : undefined;
    if (typeof origin === 'string' && origin && !isExtensionOrigin(origin)) {
      // Веб-страница не должна управлять helper'ом. Отказ до любого действия.
      this.sendJson(res, 403, { error: { code: 'helper-refused', detail: 'Запросы принимаются только от расширения.' } });
      return;
    }
    if (methodIs(req, 'OPTIONS')) {
      const headers: Record<string, string> = {
        'access-control-allow-methods': 'GET,POST',
        'access-control-allow-headers': 'content-type,x-uvd-token',
        'access-control-max-age': '600',
      };
      if (typeof origin === 'string' && isExtensionOrigin(origin)) {
        headers['access-control-allow-origin'] = origin;
        headers['vary'] = 'origin';
      }
      res.writeHead(204, headers);
      res.end();
      return;
    }
    if (this.token && req.headers['x-uvd-token'] !== this.token) {
      this.sendJson(res, 401, { error: { code: 'helper-refused', detail: 'Неверный или отсутствующий X-UVD-Token.' } });
      return;
    }

    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (methodIs(req, 'GET') && url.pathname === '/v1/health') {
      this.sendJson(res, 200, await this.health());
      return;
    }
    if (methodIs(req, 'POST') && url.pathname === '/v1/probe') {
      const body = await this.readBody(req);
      const target = targetFrom(body);
      if (!target) {
        this.sendJson(res, 400, { error: { code: 'unsupported-site', detail: 'Нужен site (youtube|vk) и id из ссылки.' } });
        return;
      }
      this.sendJson(res, 200, await this.probe(target.site, target.id));
      return;
    }
    if (methodIs(req, 'POST') && url.pathname === '/v1/jobs') {
      const body = await this.readBody(req);
      const target = targetFrom(body);
      const choice = choiceFrom(body?.choice);
      if (!target) {
        this.sendJson(res, 400, { error: { code: 'unsupported-site', detail: 'Нужен site и id.' } });
        return;
      }
      if (!choice) {
        this.sendJson(res, 400, { error: { code: 'unknown', detail: 'Некорректный выбор качества.' } });
        return;
      }
      const ytdlp = await this.runner.ytdlp();
      if (!ytdlp.ok) {
        this.sendJson(res, 503, { error: { code: 'ytdlp-missing', detail: ytdlp.error } });
        return;
      }
      this.sendJson(res, 202, this.createJob(target.site, target.id, choice).public);
      return;
    }
    const jobMatch = /^\/v1\/jobs\/([A-Za-z0-9_-]{1,80})(\/cancel|\/file)?$/.exec(url.pathname);
    if (jobMatch) {
      const job = this.store.jobs.get(jobMatch[1]!);
      if (!job) {
        this.sendJson(res, 404, { error: { code: 'not-found', detail: 'Такой задачи нет.' } });
        return;
      }
      const suffix = jobMatch[2];
      if (!suffix && methodIs(req, 'GET')) {
        this.sendJson(res, 200, job.public);
        return;
      }
      if (suffix === '/cancel' && methodIs(req, 'POST')) {
        this.cancelJob(job);
        this.sendJson(res, 200, job.public);
        return;
      }
      if (suffix === '/file' && (methodIs(req, 'GET') || methodIs(req, 'HEAD'))) {
        await this.serveFile(req, res, job);
        return;
      }
    }
    this.sendJson(res, 404, { error: { code: 'not-found', detail: `Нет маршрута ${req.method} ${url.pathname}` } });
  }

  sendJson(res: ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body);
    const headers: Record<string, string | number> = {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    };
    if (this.corsOrigin) {
      headers['access-control-allow-origin'] = this.corsOrigin;
      headers['vary'] = 'origin';
    }
    res.writeHead(status, headers);
    res.end(text);
  }

  async shutdown(): Promise<void> {
    for (const job of this.store.jobs.values()) {
      job.cancelProcess?.();
      if (job.dir) await rm(job.dir, { recursive: true, force: true }).catch(() => undefined);
    }
    this.store.jobs.clear();
    this.store.queue.length = 0;
  }

  private async health(): Promise<CompanionHealth> {
    const [ytdlp, ffmpeg] = await Promise.all([this.runner.ytdlp(), this.runner.ffmpeg()]);
    return { ok: true, version: COMPANION_VERSION, protocolVersion: COMPANION_PROTOCOL_VERSION, ytdlp, ffmpeg };
  }

  private async probe(site: ImportSite, id: string): Promise<{
    title?: string;
    durationSec?: number;
    uploader?: string;
    live?: boolean;
    formats: CompanionFormat[];
    error?: CompanionError;
  }> {
    const handle = this.runner.spawn(probeArgs(videoUrlFor(site, id)));
    const timeout = setTimeout(() => handle.cancel(), PROBE_TIMEOUT_MS);
    const result = await handle.done;
    clearTimeout(timeout);
    if (result.code !== 0) return { formats: [], error: classifyYtdlpError(`${result.stderr}\n${result.stdout}`) };
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      return { formats: [], error: { code: 'unknown', detail: 'yt-dlp вернул не-JSON метаданные.' } };
    }
    const record = parsed as Record<string, unknown>;
    const formats = Array.isArray(record.formats)
      ? record.formats.map((item) => normalizeFormat(toFormatShape(item))).filter((item): item is CompanionFormat => item != null)
      : [];
    const live = record.is_live === true || record.live_status === 'is_live';
    const payload = {
      title: typeof record.title === 'string' ? record.title : undefined,
      durationSec: typeof record.duration === 'number' ? record.duration : undefined,
      uploader: typeof record.uploader === 'string' ? record.uploader : typeof record.channel === 'string' ? record.channel : undefined,
      live,
      formats,
    };
    return live ? { ...payload, error: { code: 'live-unsupported', detail: 'yt-dlp сообщает, что это прямой эфир.' } } : payload;
  }

  private createJob(site: ImportSite, id: string, choice: QualityChoice): InternalJob {
    const jobId = `job_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const job: InternalJob = {
      public: { id: jobId, state: 'queued', site, progress: { phase: 'download' } },
      site,
      videoId: id,
      choice,
      cancelled: false,
    };
    this.store.jobs.set(jobId, job);
    this.pruneJobs();
    this.store.queue.push(jobId);
    void this.pumpQueue();
    return job;
  }

  private pruneJobs(): void {
    const finished = [...this.store.jobs.values()].filter(
      (job) => job.public.state === 'done' || job.public.state === 'error' || job.public.state === 'cancelled',
    );
    const excess = this.store.jobs.size - MAX_JOBS;
    for (const job of finished.slice(0, Math.max(0, excess))) {
      this.store.jobs.delete(job.public.id);
      if (job.dir) void rm(job.dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async pumpQueue(): Promise<void> {
    if (this.store.running) return;
    this.store.running = true;
    try {
      while (this.store.queue.length > 0) {
        const jobId = this.store.queue.shift()!;
        const job = this.store.jobs.get(jobId);
        if (!job || job.cancelled) continue;
        await this.runJob(job);
      }
    } finally {
      this.store.running = false;
    }
  }

  private async runJob(job: InternalJob): Promise<void> {
    job.public.state = 'running';
    const parent = this.tempRoot ?? tmpdir();
    job.dir = await mkdtemp(path.join(parent, 'uvd-companion-')).catch(() => undefined);
    if (!job.dir) {
      job.public.state = 'error';
      job.public.error = { code: 'unknown', detail: 'Не удалось создать временный каталог.' };
      return;
    }
    const outputTemplate = path.join(job.dir, 'media.%(ext)s');
    const titleFile = path.join(job.dir, TITLE_FILE_NAME);
    const ffmpeg = await this.runner.ffmpeg();
    const args = downloadArgs({
      choice: job.choice,
      url: videoUrlFor(job.site, job.videoId),
      outputTemplate,
      titleFile,
      ffmpegPath: ffmpeg.ok ? this.ffmpegBinary : undefined,
    });
    const handle = this.runner.spawn(args, (line) => applyLine(job, line));
    job.cancelProcess = handle.cancel;
    const result = await handle.done;
    job.cancelProcess = undefined;

    if (job.cancelled) {
      this.markCancelled(job);
      return;
    }
    if (result.code !== 0) {
      job.public.state = 'error';
      job.public.error = classifyYtdlpError(result.stderr);
      job.public.progress = undefined;
      return;
    }
    const file = await pickOutput(job.dir);
    if (!file) {
      job.public.state = 'error';
      job.public.error = { code: 'unknown', detail: 'yt-dlp завершился без ошибки, но файл не найден.' };
      return;
    }
    job.filePath = file.path;
    if (!job.public.title) job.public.title = await readTitle(path.join(job.dir, TITLE_FILE_NAME));
    job.public.filename = siteFilename(job.public.title, job.site, job.videoId, file.ext);
    job.public.ext = file.ext;
    job.public.size = file.size;
    job.public.state = 'done';
    job.public.fileUrl = `/v1/jobs/${job.public.id}/file`;
    job.public.progress = { phase: 'postprocess', percent: 100, downloadedBytes: file.size, totalBytes: file.size };
    this.pruneJobs();
  }

  private cancelJob(job: InternalJob): void {
    job.cancelled = true;
    job.cancelProcess?.();
    if (job.public.state === 'queued') {
      const index = this.store.queue.indexOf(job.public.id);
      if (index >= 0) this.store.queue.splice(index, 1);
      this.markCancelled(job);
      return;
    }
    // Процесс получил SIGTERM. Если он не завершится, состояние останется
    // прежним: helper не выдаёт отмену за факт, пока yt-dlp работает.
    const timer = setTimeout(() => {
      if (job.public.state !== 'done' && job.public.state !== 'error') this.markCancelled(job);
    }, 6_000);
    timer.unref();
  }

  private markCancelled(job: InternalJob): void {
    job.public.state = 'cancelled';
    job.public.error = { code: 'cancelled' };
    job.public.progress = undefined;
  }

  private async serveFile(req: IncomingMessage, res: ServerResponse, job: InternalJob): Promise<void> {
    if (job.public.state !== 'done' || !job.filePath) {
      this.sendJson(res, 409, { error: { code: 'unknown', detail: 'Файл ещё не готов.' } });
      return;
    }
    const info = await stat(job.filePath).catch(() => null);
    if (!info?.isFile()) {
      this.sendJson(res, 410, { error: { code: 'not-found', detail: 'Файл удалён helper\'ом.' } });
      return;
    }
    const filename = job.public.filename || path.basename(job.filePath);
    const headers: Record<string, string | number> = {
      'content-type': 'application/octet-stream',
      'accept-ranges': 'bytes',
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    };
    if (this.corsOrigin) headers['access-control-allow-origin'] = this.corsOrigin;
    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(range);
      const start = match ? Number(match[1]) : Number.NaN;
      const end = match?.[2] ? Math.min(Number(match[2]), info.size - 1) : info.size - 1;
      if (!match || !Number.isFinite(start) || start >= info.size || start > end) {
        res.writeHead(416, { 'content-range': `bytes */${info.size}` });
        res.end();
        return;
      }
      res.writeHead(206, { ...headers, 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${info.size}` });
      if (methodIs(req, 'HEAD')) {
        res.end();
        return;
      }
      createReadStream(job.filePath, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, { ...headers, 'content-length': info.size });
    if (methodIs(req, 'HEAD')) {
      res.end();
      return;
    }
    createReadStream(job.filePath).pipe(res);
  }

  private async readBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const buffer = chunk as Buffer;
      size += buffer.byteLength;
      if (size > MAX_BODY_BYTES) throw new Error('Тело запроса больше 64 КБ.');
      chunks.push(buffer);
    }
    if (chunks.length === 0) return {};
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
      return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
    } catch {
      return null;
    }
  }
}

export function videoUrlFor(site: ImportSite, id: string): string {
  return site === 'youtube' ? `https://www.youtube.com/watch?v=${id}` : `https://vk.com/video${id}`;
}

function applyLine(job: InternalJob, line: string): void {
  const progress = parseProgressLine(line);
  if (progress) {
    job.public.progress = progress;
    if (job.public.state === 'running' || job.public.state === 'postprocessing') {
      job.public.state = progress.phase === 'postprocess' ? 'postprocessing' : 'running';
    }
    return;
  }
  const post = parsePostprocessLine(line);
  if (post) {
    job.public.progress = post;
    job.public.state = 'postprocessing';
  }
}

function targetFrom(body: Record<string, unknown> | null): { site: ImportSite; id: string } | null {
  if (!body) return null;
  if (typeof body.url === 'string') {
    const detected = detectSiteImport(body.url);
    return detected ? { site: detected.site, id: detected.id } : null;
  }
  if (typeof body.site !== 'string' || typeof body.id !== 'string') return null;
  const site = body.site === 'youtube' || body.site === 'vk' ? body.site : null;
  if (!site) return null;
  const detected = detectSiteImport(videoUrlFor(site, body.id));
  if (!detected || detected.site !== site || detected.id !== body.id) return null;
  return { site, id: detected.id };
}

function choiceFrom(value: unknown): QualityChoice | null {
  if (typeof value === 'string') return parseChoiceToken(value);
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (record.kind === 'audio') {
    return { kind: 'audio', format: record.format === 'mp3' ? 'mp3' : 'm4a', label: 'Только звук' };
  }
  const height = Number(record.maxHeight);
  if (!Number.isFinite(height) || height < 16 || height > 4320) return null;
  return {
    kind: 'video',
    maxHeight: Math.round(height),
    container: record.container === 'webm' ? 'webm' : 'mp4',
    label: `${Math.round(height)}p`,
  };
}

function toFormatShape(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object') return {};
  const record = value as Record<string, unknown>;
  return {
    id: record.format_id ?? record.formatId,
    ext: record.ext,
    height: record.height,
    fps: record.fps,
    tbr: record.tbr,
    filesize: record.filesize,
    filesizeApprox: record.filesize_approx,
    vcodec: record.vcodec,
    acodec: record.acodec,
    note: record.format_note ?? record.format,
  };
}

async function readTitle(file: string): Promise<string | undefined> {
  try {
    const text = await readFile(file, 'utf8');
    const line = text.split('\n').map((item) => item.trim()).find((item) => item.startsWith('UVD_TITLE'));
    return line ? line.slice('UVD_TITLE'.length).trim().slice(0, 300) || undefined : undefined;
  } catch {
    return undefined;
  }
}

async function pickOutput(dir: string): Promise<{ path: string; ext: string; size: number } | null> {
  const entries = await readdir(dir).catch(() => [] as string[]);
  const candidates: Array<{ path: string; ext: string; size: number }> = [];
  for (const name of entries) {
    if (/\.(part|ytdl|temp)$/i.test(name)) continue;
    const full = path.join(dir, name);
    const info = await stat(full).catch(() => null);
    if (!info?.isFile() || info.size <= 0) continue;
    const ext = path.extname(name).replace(/^\./, '').toLowerCase() || 'mp4';
    candidates.push({ path: full, ext, size: info.size });
  }
  candidates.sort((left, right) => right.size - left.size);
  return candidates[0] ?? null;
}

function methodIs(req: IncomingMessage, name: string): boolean {
  return (req.method || 'GET').toUpperCase() === name;
}

function isLocalHost(host: string | undefined): boolean {
  if (!host) return false;
  const name = host.split(':')[0]?.toLowerCase() ?? '';
  return name === '127.0.0.1' || name === 'localhost' || name === '[::1]';
}

function isExtensionOrigin(origin: string): boolean {
  return /^(chrome|moz)-extension:\/\//i.test(origin) || origin === 'null';
}
