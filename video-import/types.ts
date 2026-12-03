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

export type ImportResult = ImportReady | ImportNeedsReview | ImportRejected;

export type VideoImportAdapter = {
  id: string;
  label: string;
  /** false: адаптер не входит в публичную сборку расширения. */
  shipped: boolean;
  canHandle(source: string): boolean;
  importMedia(request: ImportRequest): Promise<ImportResult>;
};
