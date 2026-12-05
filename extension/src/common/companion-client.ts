import {
  COMPANION_PROTOCOL_VERSION,
  type CompanionError,
  type CompanionHealth,
  type CompanionFormat,
  type ImportSite,
  type QualityChoice,
  type RemoteJob,
  normalizeFormat,
  parseCompanionError,
  parseHealth,
  parseRemoteJob,
} from '../common/site-import';

export type CompanionClientOptions = {
  /** Базовый адрес helper'а, например `http://127.0.0.1:8791`. */
  baseUrl: string;
  /** Необязательный общий секрет: helper принимает его в `X-UVD-Token`. */
  token?: string;
  /** Таймаут одного запроса, мс. По умолчанию 20 000. */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
};

export type FetchOutcome<T> = { ok: true; value: T } | { ok: false; error: CompanionError };

const DEFAULT_TIMEOUT = 10_000;
const JOB_POLL_MS = 500;

/**
 * Клиент локального helper'а. Ничего не скачивает сам: только JSON-запросы к
 * 127.0.0.1 и опрос прогресса. Все сетевые сбои превращаются в CompanionError,
 * чтобы UI мог показать причину и действие, а не «что-то пошло не так».
 */
export class CompanionClient {
  readonly baseUrl: string;
  private readonly token: string | undefined;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: CompanionClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.token = options.token?.trim() || undefined;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT;
    // В service worker `fetch`, сохранённый в поле, теряет `this` и падает
    // с «Illegal invocation». Привязываем его к глобальному объекту.
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  async health(): Promise<FetchOutcome<CompanionHealth>> {
    const response = await this.request('GET', '/v1/health');
    if (!response.ok) return { ok: false, error: response.error };
    const health = parseHealth(response.body);
    if (!health) {
      return { ok: false, error: { code: 'helper-refused', detail: 'Ответ /v1/health не похож на health helper\'а.' } };
    }
    if (health.protocolVersion !== COMPANION_PROTOCOL_VERSION) {
      return {
        ok: false,
        error: { code: 'helper-version', detail: `Ожидается протокол ${COMPANION_PROTOCOL_VERSION}, получен ${health.protocolVersion}.` },
      };
    }
    return { ok: true, value: health };
  }

  async probe(site: ImportSite, id: string): Promise<FetchOutcome<{ title?: string; durationSec?: number; uploader?: string; live?: boolean; formats: CompanionFormat[]; error?: CompanionError }>> {
    const response = await this.request('POST', '/v1/probe', { site, id });
    if (!response.ok) return { ok: false, error: response.error };
    const body = response.body;
    if (!body || typeof body !== 'object') {
      return { ok: false, error: { code: 'helper-refused', detail: 'Пустой ответ на /v1/probe.' } };
    }
    const record = body as Record<string, unknown>;
    const formats = Array.isArray(record.formats) ? record.formats.map(normalizeFormat).filter((item): item is CompanionFormat => item != null) : [];
    const error = parseCompanionError(record.error);
    if (error && formats.length === 0) return { ok: true, value: { formats, error } };
    return {
      ok: true,
      value: {
        formats,
        title: typeof record.title === 'string' ? record.title.slice(0, 300) : undefined,
        durationSec: typeof record.durationSec === 'number' && record.durationSec > 0 ? record.durationSec : undefined,
        uploader: typeof record.uploader === 'string' ? record.uploader.slice(0, 160) : undefined,
        live: record.live === true,
        error,
      },
    };
  }

  async startJob(site: ImportSite, id: string, choice: QualityChoice | string): Promise<FetchOutcome<RemoteJob>> {
    const payload = typeof choice === 'string' ? choice : { ...choice };
    const response = await this.request('POST', '/v1/jobs', { site, id, choice: payload });
    if (!response.ok) return { ok: false, error: response.error };
    const job = parseRemoteJob(response.body);
    if (!job) return { ok: false, error: { code: 'helper-refused', detail: 'Ответ на создание задачи не содержит корректного job.' } };
    return { ok: true, value: job };
  }

  async job(jobId: string): Promise<FetchOutcome<RemoteJob>> {
    const response = await this.request('GET', `/v1/jobs/${encodeURIComponent(jobId)}`);
    if (!response.ok) return { ok: false, error: response.error };
    const job = parseRemoteJob(response.body);
    if (!job) return { ok: false, error: { code: 'helper-refused', detail: 'Ответ на опрос задачи не содержит корректного job.' } };
    return { ok: true, value: job };
  }

  async cancel(jobId: string): Promise<FetchOutcome<RemoteJob>> {
    const response = await this.request('POST', `/v1/jobs/${encodeURIComponent(jobId)}/cancel`, {});
    if (!response.ok) return { ok: false, error: response.error };
    const job = parseRemoteJob(response.body);
    if (!job) return { ok: false, error: { code: 'helper-refused', detail: 'Ответ на отмену не содержит корректного job.' } };
    return { ok: true, value: job };
  }

  fileUrl(jobId: string): string {
    return `${this.baseUrl}/v1/jobs/${encodeURIComponent(jobId)}/file`;
  }

  /** Периодически опрашивает задачу до завершения; прерывается по сигналу. */
  async waitFor(jobId: string, options: {
    signal?: AbortSignal;
    onUpdate?: (job: RemoteJob) => void;
    pollMs?: number;
  } = {}): Promise<FetchOutcome<RemoteJob>> {
    const pollMs = options.pollMs ?? JOB_POLL_MS;
    while (true) {
      if (options.signal?.aborted) return { ok: false, error: { code: 'cancelled' } };
      const outcome = await this.job(jobId);
      if (!outcome.ok) return outcome;
      options.onUpdate?.(outcome.value);
      if (outcome.value.state === 'done' || outcome.value.state === 'error' || outcome.value.state === 'cancelled') return outcome;
      await delay(pollMs, options.signal);
    }
  }

  private async request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<
    { ok: true; body: unknown } | { ok: false; error: CompanionError }
  > {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers = new Headers({ accept: 'application/json' });
      if (body !== undefined) headers.set('content-type', 'application/json');
      if (this.token) headers.set('x-uvd-token', this.token);
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
      });
      const text = await response.text();
      const parsed = text ? safeJson(text) : undefined;
      if (response.status === 401 || response.status === 403) {
        return { ok: false, error: { code: 'helper-refused', detail: `HTTP ${response.status}` } };
      }
      if (response.status === 404) {
        return { ok: false, error: { code: 'not-found', detail: text.slice(0, 300) } };
      }
      if (!response.ok) {
        const error = parseCompanionError((parsed as { error?: unknown } | undefined)?.error);
        return { ok: false, error: error ?? { code: 'unknown', detail: `HTTP ${response.status}: ${text.slice(0, 300)}` } };
      }
      if (parsed === undefined) {
        return { ok: false, error: { code: 'helper-refused', detail: 'Helper вернул не-JSON ответ.' } };
      }
      return { ok: true, body: parsed };
    } catch (error) {
      return { ok: false, error: networkError(error, this.baseUrl) };
    } finally {
      clearTimeout(timer);
    }
  }
}

export function networkError(error: unknown, baseUrl: string): CompanionError {
  const message = error instanceof Error ? error.message : String(error);
  if (/abort/i.test(message)) {
    return { code: 'helper-unreachable', detail: `Helper не ответил за отведённое время (${baseUrl}).` };
  }
  return { code: 'helper-unreachable', detail: `${baseUrl}: ${message}` };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}
