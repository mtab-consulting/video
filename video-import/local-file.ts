import { stat } from 'node:fs/promises';
import type { ImportRequest, ImportResult, VideoImportAdapter } from './types';

function isRemote(source: string): boolean {
  return /^https?:\/\//i.test(source) || source.startsWith('blob:');
}

export const localFileAdapter: VideoImportAdapter = {
  id: 'local-file',
  label: 'Локальный файл',
  shipped: true,
  canHandle(source: string): boolean {
    return source.trim().length > 0 && !isRemote(source);
  },
  async importMedia(request: ImportRequest): Promise<ImportResult> {
    const source = request.source.trim();
    if (!this.canHandle(source)) {
      return { status: 'rejected', adapterId: this.id, reason: 'Нужен путь к локальному файлу.' };
    }
    const startSec = normalizeStart(request.startSec);
    const endSec = normalizeEnd(request.endSec, startSec);
    if (endSec === 'invalid') {
      return { status: 'rejected', adapterId: this.id, reason: 'Конец фрагмента раньше начала.' };
    }
    let bytes = 0;
    try {
      const info = await stat(source);
      if (!info.isFile()) {
        return { status: 'rejected', adapterId: this.id, reason: 'Путь не является файлом.' };
      }
      bytes = info.size;
    } catch {
      return { status: 'rejected', adapterId: this.id, reason: 'Файл не найден.' };
    }
    if (bytes <= 0) {
      return { status: 'rejected', adapterId: this.id, reason: 'Файл пустой.' };
    }
    return {
      status: 'ready',
      adapterId: this.id,
      filePath: source,
      bytes,
      startSec,
      endSec,
    };
  },
};

function normalizeStart(value: number | undefined): number {
  if (value == null || !Number.isFinite(value) || value < 0) return 0;
  return value;
}

function normalizeEnd(value: number | undefined, startSec: number): number | null | 'invalid' {
  if (value == null) return null;
  if (!Number.isFinite(value) || value < 0) return 'invalid';
  if (value <= startSec) return 'invalid';
  return value;
}
