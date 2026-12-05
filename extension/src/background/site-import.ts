import browser from 'webextension-polyfill';
import type { Candidate, DownloadTask, TabSession } from '../common/types';
import {
  type CompanionError,
  type CompanionFormat,
  type CompanionHealth,
  type QualityChoice,
  type RemoteJob,
  choiceToken,
  parseChoiceToken,
  qualityChoices,
  siteFilename,
} from '../common/site-import';
import { CompanionClient, type FetchOutcome } from '../common/companion-client';

export type SiteProbeOutcome =
  | { ok: true; title?: string; durationSec?: number; uploader?: string; live?: boolean; formats: CompanionFormat[]; choices: QualityChoice[]; health: CompanionHealth; error?: undefined }
  | { ok: false; error: CompanionError };

export type SiteImportDeps = {
  readSettings: () => Promise<{ enabled: boolean; companionUrl: string; companionToken: string }>;
  mutate: (tabId: number, fn: (session: TabSession) => void | Promise<void>) => Promise<TabSession>;
  load: (tabId: number) => Promise<TabSession>;
  findCandidate: (session: TabSession, id: string) => Candidate | undefined;
  newTaskId: () => string;
  scheduleProgressPoll: () => void;
};

/**
 * Оркестрация площадочного импорта. Держит только тонкую логику поверх
 * CompanionClient: проверка helper'а, проба качеств, запуск задачи, опрос
 * прогресса и передача готового файла в загрузки браузера.
 */
export class SiteImportService {
  constructor(private readonly deps: SiteImportDeps) {}

  private async client(): Promise<CompanionClient | { error: CompanionError }> {
    const settings = await this.deps.readSettings();
    if (!settings.enabled) {
      return { error: { code: 'helper-refused', detail: 'Импорт с площадок выключен в настройках расширения.' } };
    }
    return new CompanionClient({ baseUrl: settings.companionUrl, token: settings.companionToken });
  }

  async health(): Promise<FetchOutcome<CompanionHealth>> {
    const settings = await this.deps.readSettings();
    const client = new CompanionClient({ baseUrl: settings.companionUrl, token: settings.companionToken });
    return client.health();
  }

  async probe(tabId: number, candidateId: string): Promise<SiteProbeOutcome> {
    const session = await this.deps.load(tabId);
    const candidate = this.deps.findCandidate(session, candidateId);
    if (!candidate?.importSite || !candidate.importId) {
      return { ok: false, error: { code: 'unsupported-site', detail: 'Это не площадочная карточка.' } };
    }
    const clientOrError = await this.client();
    if ('error' in clientOrError) {
      await this.recordError(tabId, candidateId, clientOrError.error);
      return { ok: false, error: clientOrError.error };
    }
    const client = clientOrError;

    const health = await client.health();
    if (!health.ok) {
      await this.recordError(tabId, candidateId, health.error);
      return { ok: false, error: health.error };
    }
    if (!health.value.ytdlp.ok) {
      await this.recordError(tabId, candidateId, { code: 'ytdlp-missing', detail: health.value.ytdlp.error });
      return { ok: false, error: { code: 'ytdlp-missing', detail: health.value.ytdlp.error } };
    }

    const probed = await client.probe(candidate.importSite, candidate.importId);
    if (!probed.ok) {
      await this.recordError(tabId, candidateId, probed.error);
      return { ok: false, error: probed.error };
    }
    if (probed.value.error) {
      await this.recordError(tabId, candidateId, probed.value.error);
      return { ok: false, error: probed.value.error };
    }

    const choices = qualityChoices(probed.value.formats);
    await this.deps.mutate(tabId, (current) => {
      const live = this.deps.findCandidate(current, candidateId);
      if (!live) return;
      if (probed.value.title) live.title = probed.value.title;
      if (probed.value.durationSec) live.durationSec = probed.value.durationSec;
      live.downloadability = choices.length > 0 ? 'companion' : 'unsupported';
      live.validation = 'valid';
      live.importChecked = true;
      live.importError = undefined;
      live.importFormats = probed.value.formats;
      live.importChoices = choices;
      live.importUploader = probed.value.uploader;
      live.diagnosticHints = [
        `Качеств: ${choices.length}.`,
        ...(probed.value.uploader ? [`Автор: ${probed.value.uploader}.`] : []),
      ];
    });
    return {
      ok: true,
      title: probed.value.title,
      durationSec: probed.value.durationSec,
      uploader: probed.value.uploader,
      live: probed.value.live,
      formats: probed.value.formats,
      choices,
      health: health.value,
    };
  }

  async start(tabId: number, candidateId: string, token: string): Promise<{ ok: boolean; task?: DownloadTask; error?: CompanionError }> {
    const choice = parseChoiceToken(token);
    if (!choice) return { ok: false, error: { code: 'unknown', detail: 'Неизвестное качество.' } };
    const session = await this.deps.load(tabId);
    const candidate = this.deps.findCandidate(session, candidateId);
    if (!candidate?.importSite || !candidate.importId) {
      return { ok: false, error: { code: 'unsupported-site', detail: 'Это не площадочная карточка.' } };
    }
    const clientOrError = await this.client();
    if ('error' in clientOrError) return { ok: false, error: clientOrError.error };
    const client = clientOrError;

    const running = session.downloads.find(
      (item) => item.candidateId === candidateId && (item.state === 'downloading' || item.state === 'assembling' || item.state === 'validating'),
    );
    if (running) return { ok: true, task: running };

    // На провод уходит токен, а не объект: формат один для обоих направлений.
    const started = await client.startJob(candidate.importSite, candidate.importId, token);
    if (!started.ok) return { ok: false, error: started.error };

    const task: DownloadTask = {
      id: this.deps.newTaskId(),
      candidateId,
      state: 'downloading',
      filename: siteFilename(candidate.title, candidate.importSite, candidate.importId, choice.kind === 'audio' ? (choice.format === 'mp3' ? 'mp3' : 'm4a') : choice.container),
      companionJobId: started.value.id,
      companionChoice: choiceToken(choice),
      updatedAt: Date.now(),
    };
    await this.deps.mutate(tabId, (current) => {
      current.downloads.unshift(task);
      current.downloads = current.downloads.slice(0, 20);
    });
    return { ok: true, task };
  }

  /** Опрашивает helper по активным задачам площадок. Вызывается из UI-тика. */
  async sync(tabId: number): Promise<void> {
    const session = await this.deps.load(tabId);
    const active = session.downloads.filter(
      (task) => task.companionJobId && (task.state === 'downloading' || task.state === 'assembling' || task.state === 'verifying'),
    );
    if (active.length === 0) return;
    const clientOrError = await this.client();
    if ('error' in clientOrError) return;
    const client = clientOrError;

    for (const task of active) {
      const outcome = await client.job(task.companionJobId!);
      if (!outcome.ok) {
        if (outcome.error.code === 'helper-unreachable') {
          await this.failTask(tabId, task.id, outcome.error);
        }
        continue;
      }
      await this.applyJob(tabId, task, outcome.value, client);
    }
  }

  async cancel(tabId: number, taskId: string): Promise<void> {
    const session = await this.deps.load(tabId);
    const task = session.downloads.find((item) => item.id === taskId);
    if (!task?.companionJobId) return;
    const clientOrError = await this.client();
    if ('error' in clientOrError) return;
    await clientOrError.cancel(task.companionJobId);
    await this.deps.mutate(tabId, (current) => {
      const live = current.downloads.find((item) => item.id === taskId);
      if (!live || live.state === 'completed') return;
      live.state = 'cancelled';
      live.error = 'Скачивание отменено.';
      live.action = 'Запустите снова, если файл нужен.';
      live.updatedAt = Date.now();
    });
  }

  private async applyJob(tabId: number, task: DownloadTask, job: RemoteJob, client: CompanionClient): Promise<void> {
    if (job.state === 'error') {
      await this.failTask(tabId, task.id, job.error ?? { code: 'unknown' });
      return;
    }
    if (job.state === 'cancelled') {
      await this.deps.mutate(tabId, (current) => {
        const live = current.downloads.find((item) => item.id === task.id);
        if (!live || live.state === 'completed') return;
        live.state = 'cancelled';
        live.error = 'Скачивание отменено.';
        live.updatedAt = Date.now();
      });
      return;
    }
    if (job.state === 'done') {
      await this.deliver(tabId, task.id, job, client);
      return;
    }
    await this.deps.mutate(tabId, (current) => {
      const live = current.downloads.find((item) => item.id === task.id);
      if (!live || live.state === 'completed' || live.state === 'failed') return;
      live.state = job.state === 'postprocessing' ? 'assembling' : 'downloading';
      if (job.progress?.downloadedBytes != null) live.bytesReceived = job.progress.downloadedBytes;
      if (job.progress?.totalBytes) {
        live.totalBytes = job.progress.totalBytes;
        live.expectedBytes = job.progress.totalBytes;
      }
      if (job.filename) live.filename = job.filename;
      live.updatedAt = Date.now();
    });
  }

  private async deliver(tabId: number, taskId: string, job: RemoteJob, client: CompanionClient): Promise<void> {
    const session = await this.deps.load(tabId);
    const task = session.downloads.find((item) => item.id === taskId);
    if (!task || task.state === 'completed') return;
    const filename = job.filename || task.filename;
    try {
      const downloadId = await browser.downloads.download({
        url: client.fileUrl(job.id),
        filename,
        conflictAction: 'uniquify',
        saveAs: false,
      });
      await this.deps.mutate(tabId, (current) => {
        const live = current.downloads.find((item) => item.id === taskId);
        if (!live) return;
        live.browserDownloadId = downloadId;
        live.state = 'verifying';
        live.filename = filename;
        if (job.size) {
          live.expectedBytes = job.size;
          live.totalBytes = job.size;
          live.bytesReceived = job.size;
        }
        live.error = undefined;
        live.action = 'Файл отдаёт локальный helper. Браузер сохраняет его в загрузки.';
        live.updatedAt = Date.now();
      });
      this.deps.scheduleProgressPoll();
    } catch (error) {
      await this.failTask(tabId, taskId, {
        code: 'unknown',
        detail: `Браузер не начал сохранять файл helper'а: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  /** Запоминает причину отказа в карточке, чтобы popup показал её после перерисовки. */
  private async recordError(tabId: number, candidateId: string, error: CompanionError): Promise<void> {
    await this.deps.mutate(tabId, (current) => {
      const live = this.deps.findCandidate(current, candidateId);
      if (!live) return;
      live.importChecked = true;
      live.importError = error;
      live.importChoices = undefined;
      live.importFormats = undefined;
    });
  }

  private async failTask(tabId: number, taskId: string, error: CompanionError): Promise<void> {    await this.deps.mutate(tabId, (current) => {
      const live = current.downloads.find((item) => item.id === taskId);
      if (!live || live.state === 'completed') return;
      live.state = error.code === 'cancelled' ? 'cancelled' : 'failed';
      live.error = error.detail || error.code;
      live.action = 'Откройте «Подробнее» на карточке: там причина и что сделать.';
      live.updatedAt = Date.now();
    });
  }
}
