import type { ByteSink } from '../discovery/hls-assemble';
import { WholeFileError } from './whole-file';

export type DiskStream = {
  sink: ByteSink;
  finish(): Promise<{ url: string; size: number }>;
  release(): Promise<void>;
  abort(): Promise<void>;
};

export function canStreamToDisk(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.storage?.getDirectory === 'function';
}

export async function openDiskStream(): Promise<DiskStream> {
  const root = await navigator.storage.getDirectory();
  const name = `uvd-${crypto.randomUUID()}`;
  const handle = await root.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  let closed = false;
  let size = 0;
  let url: string | undefined;
  const drop = async (): Promise<void> => {
    if (url) {
      URL.revokeObjectURL(url);
      url = undefined;
    }
    await root.removeEntry(name).catch(() => undefined);
  };
  return {
    sink: {
      async write(chunk) {
        try {
          const copy = new Uint8Array(chunk.byteLength);
          copy.set(chunk);
          await writable.write(copy);
          size += chunk.byteLength;
        } catch (error) {
          const quota = error instanceof DOMException && (error.name === 'QuotaExceededError' || error.name === 'NS_ERROR_DOM_QUOTA_REACHED');
          if (quota) {
            throw new WholeFileError(
              'Временное хранилище браузера заполнено.',
              'Освободите место на диске и повторите. Уже записанный кусок не сохраняется как готовый ролик.',
              'too-large',
            );
          }
          throw error;
        }
      },
    },
    async finish() {
      if (!closed) {
        closed = true;
        await writable.close();
      }
      const file = await handle.getFile();
      url = URL.createObjectURL(file);
      return { url, size: file.size || size };
    },
    async release() {
      await drop();
    },
    async abort() {
      if (!closed) {
        closed = true;
        await writable.abort().catch(() => undefined);
      }
      await drop();
    },
  };
}
