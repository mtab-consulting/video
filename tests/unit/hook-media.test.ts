import { describe, expect, it } from 'vitest';
import { compareVisible } from '../../extension/src/common/format';
import { buildDiagnosticReport, reportContainsSecrets } from '../../extension/src/common/report';
import { applyHookBatch, applyNetwork, createSession, finalizeSession, visibleCandidates } from '../../extension/src/discovery/candidate-manager';
import { parseHlsPlaylist } from '../../extension/src/discovery/hls-playlist';
import { observationsFromHook } from '../../extension/src/discovery/hook-report';

const master = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Русский",LANGUAGE="ru",URI="audio/ru.m3u8?sig=1"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Русский",LANGUAGE="ru",URI="subs/ru.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=854x480,CODECS="avc1.42e01e,mp4a.40.2",AUDIO="audio",SUBTITLES="subs"
480/index.m3u8?token=keepme
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="audio",SUBTITLES="subs"
720/index.m3u8?token=keepme
`;

describe('разбор плейлиста и JSON', () => {
  it('собирает один master с вариантами и сохраняет подпись', () => {
    const playlist = parseHlsPlaylist(master, 'https://cdn.test/media/master.m3u8');
    expect(playlist.kind).toBe('master');
    expect(playlist.variants.map((variant) => variant.label)).toEqual(['480p', '720p']);
    expect(playlist.variants[0]?.url).toBe('https://cdn.test/media/480/index.m3u8?token=keepme');
    expect(playlist.audioTracks[0]).toMatchObject({ label: 'Русский', url: 'https://cdn.test/media/audio/ru.m3u8?sig=1' });
    expect(playlist.subtitles[0]?.url).toBe('https://cdn.test/media/subs/ru.m3u8');
    expect(playlist.drm).toBe('none');
  });

  it('помечает SAMPLE-AES как DRM, а AES-128 как подозрение', () => {
    const sample = parseHlsPlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,KEYFORMAT="com.apple.streamingkeydelivery"\n#EXTINF:1,\na.ts\n', 'https://cdn.test/a.m3u8');
    const aes = parseHlsPlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key"\n#EXTINF:1,\na.ts\n#EXT-X-ENDLIST\n', 'https://cdn.test/a.m3u8');
    expect(sample.drm).toBe('confirmed');
    expect(aes.drm).toBe('suspected');
    expect(aes.live).toBe(false);
  });

  it('считает media без ENDLIST живым окном', () => {
    const live = parseHlsPlaylist('#EXTM3U\n#EXTINF:2,\na.ts\n', 'https://cdn.test/live.m3u8');
    expect(live.kind).toBe('media');
    expect(live.live).toBe(true);
    expect(live.durationSec).toBe(2);
  });

  it('достаёт m3u8 из JSON fetch и не берёт адрес лицензии', () => {
    const found = observationsFromHook({
      via: 'fetch',
      url: 'https://example.test/api/sources.json',
      pageUrl: 'https://example.test/watch',
      mime: 'application/json',
      status: 200,
      text: JSON.stringify({
        sources: [{ file: '/x.m3u8?token=keepme', widevine: true }],
        licenseUrl: 'https://license.test/widevine',
      }),
    });
    expect(found.map((item) => item.url)).toEqual(['https://example.test/x.m3u8?token=keepme']);
    expect(found[0]).toMatchObject({ origin: 'player-config', extraOrigins: ['fetch-hook'], drm: 'confirmed' });
  });

  it('помечает DASH с ContentProtection и не вытаскивает ключ', () => {
    const found = observationsFromHook({
      via: 'fetch',
      url: 'https://cdn.test/video.mpd?token=keepme',
      pageUrl: 'https://cdn.test/watch',
      mime: 'application/dash+xml',
      status: 200,
      text: '<MPD><ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/></MPD>',
    });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ url: 'https://cdn.test/video.mpd?token=keepme', drm: 'confirmed' });
    expect(JSON.stringify(found)).not.toContain('edef8ba9');
  });

  it('узнаёт плейлист без расширения по MIME', () => {
    const found = observationsFromHook({
      via: 'xhr',
      url: 'https://cdn.test/stream?id=123',
      pageUrl: 'https://cdn.test/watch',
      mime: 'application/vnd.apple.mpegurl',
      status: 200,
      text: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000,RESOLUTION=640x360\nlow.m3u8\n',
    });
    expect(found[0]?.url).toBe('https://cdn.test/stream?id=123');
    expect(found[0]?.variants?.[0]?.url).toBe('https://cdn.test/low.m3u8');
  });
});

describe('группировка потока', () => {
  it('прячет варианты master и раскладывает сегменты по двум роликам', () => {
    const session = createSession(8, 'https://cdn.test/watch');
    applyHookBatch(session, observationsFromHook({
      via: 'fetch',
      url: 'https://cdn.test/media/master.m3u8?token=keepme',
      pageUrl: 'https://cdn.test/watch',
      mime: 'application/vnd.apple.mpegurl',
      status: 200,
      text: master,
    }), 0, 'https://cdn.test/watch', 'https://cdn.test/watch', 8_000);
    applyNetwork(session, {
      tabId: 8,
      frameId: 0,
      url: 'https://cdn.test/media/480/index.m3u8?token=keepme',
      mimeType: 'application/vnd.apple.mpegurl',
      httpStatus: 200,
    }, 8_100);
    for (let index = 0; index < 100; index += 1) {
      applyNetwork(session, { tabId: 8, frameId: 0, url: `https://cdn.test/media/480/${index}.ts`, mimeType: 'video/mp2t', httpStatus: 200 }, 8_200);
      applyNetwork(session, { tabId: 8, frameId: 0, url: `https://cdn.test/media/720/${index}.ts`, mimeType: 'video/mp2t', httpStatus: 200 }, 8_200);
    }
    const visible = visibleCandidates(session);
    expect(visible).toHaveLength(1);
    expect(visible[0]?.url).toBe('https://cdn.test/media/master.m3u8?token=keepme');
    expect(visible[0]?.segmentCount).toBe(200);
    expect(visible[0]?.downloadability).toBe('assemble');
    const report = buildDiagnosticReport(finalizeSession(session, 8_200));
    expect(reportContainsSecrets(report, ['keepme'])).toBe(false);
  });

  it('не склеивает сегменты двух разных папок', () => {
    const session = createSession(9, 'https://cdn.test/two');
    applyNetwork(session, { tabId: 9, frameId: 0, url: 'https://cdn.test/hls/a/index.m3u8', mimeType: 'application/vnd.apple.mpegurl', httpStatus: 200 }, 9_000);
    applyNetwork(session, { tabId: 9, frameId: 0, url: 'https://cdn.test/hls/b/index.m3u8', mimeType: 'application/vnd.apple.mpegurl', httpStatus: 200 }, 9_000);
    for (let index = 0; index < 100; index += 1) {
      applyNetwork(session, { tabId: 9, frameId: 0, url: `https://cdn.test/hls/a/seg-${index}.ts`, httpStatus: 200 }, 9_100);
      applyNetwork(session, { tabId: 9, frameId: 0, url: `https://cdn.test/hls/b/seg-${index}.ts`, httpStatus: 200 }, 9_100);
    }
    const visible = visibleCandidates(session);
    expect(visible).toHaveLength(2);
    expect(visible.map((candidate) => candidate.segmentCount).sort()).toEqual([100, 100]);
  });

  it('оставляет общий каталог без приписки, если ролик не различить', () => {
    const session = createSession(10, 'https://cdn.test/flat');
    applyNetwork(session, { tabId: 10, frameId: 0, url: 'https://cdn.test/hls/a.m3u8', mimeType: 'application/vnd.apple.mpegurl', httpStatus: 200 }, 10_000);
    applyNetwork(session, { tabId: 10, frameId: 0, url: 'https://cdn.test/hls/b.m3u8', mimeType: 'application/vnd.apple.mpegurl', httpStatus: 200 }, 10_000);
    applyNetwork(session, { tabId: 10, frameId: 0, url: 'https://cdn.test/hls/seg/1.ts', mimeType: 'video/mp2t', httpStatus: 200 }, 10_100);
    expect(visibleCandidates(session)).toHaveLength(2);
    expect(visibleCandidates(session).every((candidate) => (candidate.segmentCount ?? 0) === 0)).toBe(true);
  });

  it('ставит файл и манифест выше blob той же длительности', () => {
    const ranked = [
      { sourceType: 'blob-file', durationSec: 360, contentLength: undefined, confidence: 95, lastSeenAt: 2 },
      { sourceType: 'hls', durationSec: 30, contentLength: undefined, confidence: 90, lastSeenAt: 1 },
    ].sort(compareVisible);
    expect(ranked.map((item) => item.sourceType)).toEqual(['hls', 'blob-file']);
  });
});
