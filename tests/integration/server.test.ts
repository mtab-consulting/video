import { describe, expect, it } from 'vitest';
import { startFixtureServer } from '../../fixtures/server';
import { readWholeFile, WholeFileError } from '../../extension/src/background/whole-file';
import { sniffMedia } from '../../extension/src/discovery/media-sniff';

/**
 * Проверки настоящего пути загрузки на фикстурном сервере.
 *
 * Раньше здесь стоял отдельный «проверочный» запрос (`probeMedia`): он ходил
 * на сервер ради 32 байт, а потом файл качался ещё раз целиком. Теперь
 * проверка содержимого идёт по тем же байтам, что попали в файл, поэтому и
 * тесты смотрят на `readWholeFile`, а не на отдельную пробу.
 */
describe('локальный сервер фикстур', () => {
  it('отдаёт MP4 и MIME без расширения', async () => {
    const server = await startFixtureServer(0);
    try {
      const ranged = await fetch(`${server.baseUrl}/media/sample.mp4`, { headers: { Range: 'bytes=0-31' } });
      expect(ranged.status).toBe(206);
      expect(ranged.headers.get('content-type')).toContain('video/mp4');
      const clip = await fetch(`${server.baseUrl}/media/clip`);
      expect(clip.headers.get('content-type')).toContain('video/mp4');

      const file = await readWholeFile(`${server.baseUrl}/media/sample.mp4`);
      expect(file.total).toBeGreaterThan(10_000);
      const sniffed = sniffMedia(file.report.head, file.report.mime);
      expect(sniffed.ok).toBe(true);
      expect(sniffed.container).toBe('mp4');
      expect(file.report.ranged).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('явно отвергает 401, 403, 404 и HTML-ловушку без лишних повторов', async () => {
    const server = await startFixtureServer(0);
    try {
      await expect(readWholeFile(`${server.baseUrl}/media/protected.mp4`)).rejects.toMatchObject({ code: 'http' });
      await expect(readWholeFile(`${server.baseUrl}/media/forbidden.mp4`)).rejects.toMatchObject({ code: 'http' });
      await expect(readWholeFile(`${server.baseUrl}/media/missing.mp4`)).rejects.toMatchObject({ code: 'http' });
      await expect(readWholeFile(`${server.baseUrl}/media/html-trap.mp4`)).rejects.toBeInstanceOf(WholeFileError);
      await expect(readWholeFile(`${server.baseUrl}/media/html-trap.mp4`)).rejects.toThrow(/HTML/);

      const expired = await fetch(`${server.baseUrl}/media/expired.mp4?exp=1000000000`);
      expect(expired.headers.get('x-link-expired')).toBe('true');
    } finally {
      await server.close();
    }
  });

  it('докачивает файл с места обрыва, а не с нуля', async () => {
    const server = await startFixtureServer(0);
    try {
      const size = 512 * 1024;
      const url = `${server.baseUrl}/slow/file?size=${size}&latency=5&rate=0`;
      await fetch(`${server.baseUrl}/slow/reset`);
      const file = await readWholeFile(url, { expectedBytes: size, chunkSize: 128 * 1024, connections: 2 });
      const counters = await (await fetch(`${server.baseUrl}/slow/stats`)).json() as { bytes: number; requests: number };
      expect(file.bytes.byteLength).toBe(size);
      // Каждый байт скачан один раз: ни пробы, ни повторного полного чтения.
      expect(counters.bytes).toBe(size);
      expect(counters.requests).toBeGreaterThan(1);
    } finally {
      await server.close();
    }
  });
});
