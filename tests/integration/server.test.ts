import { describe, expect, it } from 'vitest';
import { startFixtureServer } from '../../fixtures/server';
import { probeMedia } from '../../extension/src/discovery/probe';

describe('локальный сервер фикстур', () => {
  it('отдаёт MP4, MIME без расширения, ошибки доступа и HTML-ловушку', async () => {
    const server = await startFixtureServer(0);
    try {
      const mp4 = await fetch(`${server.baseUrl}/media/sample.mp4`, { headers: { Range: 'bytes=0-31' } });
      expect(mp4.status).toBe(206);
      expect(mp4.headers.get('content-type')).toContain('video/mp4');
      const clip = await fetch(`${server.baseUrl}/media/clip`);
      expect(clip.headers.get('content-type')).toContain('video/mp4');
      expect((await fetch(`${server.baseUrl}/media/protected.mp4`)).status).toBe(401);
      expect((await fetch(`${server.baseUrl}/media/expired.mp4?exp=1000000000`)).headers.get('x-link-expired')).toBe('true');
      const probe = await probeMedia(`${server.baseUrl}/media/sample.mp4`);
      expect(probe.ok).toBe(true);
      expect(probe.container).toBe('mp4');
      const trap = await probeMedia(`${server.baseUrl}/media/html-trap.mp4`);
      expect(trap.ok).toBe(false);
      expect(trap.message).toContain('HTML');
      const denied = await probeMedia(`${server.baseUrl}/media/protected.mp4`);
      expect(denied.validation).toBe('forbidden');
      expect(denied.code).toBe('HTTP_401_403');
    } finally {
      await server.close();
    }
  });
});
