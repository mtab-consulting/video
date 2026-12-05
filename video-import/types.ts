import type { CompanionError, CompanionFormat, ImportSite } from '../extension/src/common/site-import';

export type ImportRequest = {
  source: string;
  startSec?: number;
  endSec?: number;
};

export type ImportReady = {
  status: 'ready';
  adapterId: string;
  filePath: string;
  bytes: number;
  startSec: number;
  endSec: number | null;
};

export type ImportNeedsReview = {
  status: 'needs-legal-review';
  adapterId: string;
  blockers: readonly string[];
};

export type ImportRejected = {
  status: 'rejected';
  adapterId: string;
  reason: string;
};

/** Функция есть, но пользователь её не включал: это не ошибка, а выбор по умолчанию. */
export type ImportNeedsOptIn = {
  status: 'needs-opt-in';
  adapterId: string;
  blockers: readonly string[];
};

/** Helper недоступен или yt-dlp сломан. Причина машинная, текст — в UI. */
export type ImportHelperError = {
  status: 'helper-error';
  adapterId: string;
  error: CompanionError;
};

/** Helper ответил, но сам сайт отказал: приватное видео, вход, DRM и т. п. */
export type ImportSourceError = {
  status: 'source-error';
  adapterId: string;
  error: CompanionError;
};

/** Ссылка распознана, метаданные и форматы получены. Скачивание — отдельным шагом. */
export type ImportResolved = {
  status: 'resolved';
  adapterId: string;
  site: ImportSite;
  id: string;
  title?: string;
  durationSec?: number;
  formats: CompanionFormat[];
};

export type ImportResult =
  | ImportReady
  | ImportNeedsReview
  | ImportRejected
  | ImportNeedsOptIn
  | ImportHelperError
  | ImportSourceError
  | ImportResolved;

export type VideoImportAdapter = {
  id: string;
  label: string;
  /** false: адаптер не входит в публичную сборку расширения. */
  shipped: boolean;
  canHandle(source: string): boolean;
  importMedia(request: ImportRequest): Promise<ImportResult>;
};
