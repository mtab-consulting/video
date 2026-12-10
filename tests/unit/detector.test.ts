import { describe, expect, it } from 'vitest';
import { compareCandidates, describeDownload, formatBytes, formatDuration } from '../../extension/src/common/format';
import { buildDiagnostics } from '../../extension/src/common/diagnostics';
import { buildDiagnosticReport, reportContainsSecrets } from '../../extension/src/common/report';
import { isExpiredUrl, maskUrl, resolveHttpUrl } from '../../extension/src/common/url-utils';
import type { Candidate } from '../../extension/src/common/types';
import {
  applyBatch,
  applyNetwork,
  applySpaNavigation,
  createSession,
  finalizeSession,
  visibleCandidates,
} from '../../extension/src/discovery/candidate-manager';
import { extractVideoMetadata, parseIsoDuration } from '../../extension/src/discovery/metadata-parser';
import { fullFileSize, sniffMedia } from '../../extension/src/discovery/media-sniff';
import { classifyUrl } from '../../extension/src/discovery/url-classifier';

describe('классификация адресов', () => {
  it('оценивает currentSrc с video/mp4 в 95', () => {
    const result = classifyUrl('https://cdn.test/a.mp4?token=1', 'video/mp4', { fromCurrentSrc: true, fromVideoElement: true, origin: 'dom' });
    expect(result.sourceType).toBe('direct');
    expect(result.confidence).toBe(95);
    expect(result.downloadability).toBe('direct');
  });

  it('распознаёт m3u8 по сети как HLS', () => {
    const result = classifyUrl('https://cdn.test/master.m3u8', '', { origin: 'webrequest' });
    expect(result.sourceType).toBe('hls');
    expect(result.confidence).toBe(90);
    expect(result.downloadability).toBe('assemble');
  });

  it('распознаёт HLS без расширения, если в адресе есть /hls/', () => {
    const result = classifyUrl('https://cdn.test/hls/master?token=1', '', { origin: 'resource-timing' });
    expect(result.sourceType).toBe('hls');
    expect(result.downloadability).toBe('assemble');
    expect(result.suppressed).toBe(false);
  });

  it('считает blob готовым файлом в памяти страницы', () => {
    const result = classifyUrl('blob:https://site.test/11111111-1111-1111-1111-111111111111', 'video/mp4', { isBlob: true });
    expect(result.sourceType).toBe('blob-file');
    expect(result.downloadability).toBe('direct');
  });

  it('не предлагает скачивание MediaSource', () => {
    const result = classifyUrl('blob:https://site.test/22222222-2222-2222-2222-222222222222', '', { isBlob: true, mse: true });
    expect(result.sourceType).toBe('media-source');
    expect(result.downloadability).toBe('unsupported');
  });

  it('распознаёт MPEG-URL без расширения файла', () => {
    const result = classifyUrl('https://cdn.test/stream?id=123', 'application/vnd.apple.mpegurl', { origin: 'webrequest' });
    expect(result.sourceType).toBe('hls');
    expect(result.confidence).toBe(90);
  });

  it('даёт og:video уверенность 70', () => {
    expect(classifyUrl('https://cdn.test/a.mp4', '', { origin: 'metadata', via: 'og' }).confidence).toBe(70);
  });

  it('даёт JSON-LD уверенность 80', () => {
    expect(classifyUrl('https://cdn.test/a.mp4', '', { origin: 'metadata', via: 'jsonld' }).confidence).toBe(80);
  });

  it('не показывает сегмент отдельным роликом', () => {
    const result = classifyUrl('https://cdn.test/seg-1.ts?sig=1', 'video/mp2t');
    expect(result.suppressed).toBe(true);
    expect(result.confidence).toBe(15);
    expect(result.downloadability).toBe('unsupported');
  });

  it('слабо оценивает случайную строку mp4 в скрипте', () => {
    expect(classifyUrl('https://cdn.test/maybe.mp4', '', { via: 'script' }).confidence).toBe(40);
  });
});

describe('нормализация URL', () => {
  it('сохраняет query и убирает hash', () => {
    expect(resolveHttpUrl('/a.mp4?token=abc#t=1', 'https://example.test/watch')).toBe('https://example.test/a.mp4?token=abc');
  });

  it('маскирует все параметры запроса', () => {
    expect(maskUrl('https://cdn.test/a.mp4?token=supersecret&exp=123')).toBe('https://cdn.test/a.mp4?token=***&exp=***');
  });

  it('считает прошлый exp просроченным', () => {
    expect(isExpiredUrl('https://cdn.test/a.mp4?exp=1000000000', Date.parse('2026-11-02T00:00:00Z'))).toBe(true);
    expect(isExpiredUrl('https://cdn.test/a.mp4?exp=4102444800', Date.parse('2026-11-02T00:00:00Z'))).toBe(false);
  });
});

describe('кандидаты', () => {
  it('объединяет DOM и сеть и поднимает уверенность до 95', () => {
    const session = createSession(1, 'https://example.test/watch');
    applyBatch(session, {
      pageUrl: 'https://example.test/watch',
      frameUrl: 'https://example.test/watch',
      hookLate: false,
      documentTitle: 'Урок',
      hasEmptyMediaElement: false,
      inaccessibleFrames: [],
      observations: [{
        url: 'https://example.test/a.mp4',
        origin: 'dom',
        via: 'video',
        fromCurrentSrc: true,
        title: 'Урок',
      }],
    }, 0, 1_000);
    applyNetwork(session, {
      tabId: 1,
      frameId: 0,
      url: 'https://example.test/a.mp4',
      mimeType: 'video/mp4',
      httpStatus: 200,
    }, 1_100);
    finalizeSession(session, 1_100);
    expect(visibleCandidates(session)).toHaveLength(1);
    expect(visibleCandidates(session)[0]?.confidence).toBe(95);
    expect(visibleCandidates(session)[0]?.origins).toEqual(['dom', 'webrequest']);
    expect(visibleCandidates(session)[0]?.mimeType).toBe('video/mp4');
  });

  it('оставляет ровно два ролика среди двухсот сегментов', () => {
    const session = createSession(2, 'https://example.test/two');
    applyBatch(session, {
      pageUrl: 'https://example.test/two',
      frameUrl: 'https://example.test/two',
      hookLate: false,
      documentTitle: 'Два ролика',
      hasEmptyMediaElement: false,
      inaccessibleFrames: [],
      observations: [
        { url: '/one.mp4', origin: 'dom', via: 'video', fromCurrentSrc: true },
        { url: '/two.webm', origin: 'dom', via: 'video', fromCurrentSrc: true },
      ],
    }, 0, 2_000);
    for (let index = 0; index < 200; index += 1) {
      applyNetwork(session, { tabId: 2, frameId: 0, url: `https://example.test/seg/${index}.ts`, mimeType: 'video/mp2t', httpStatus: 200 }, 2_100);
    }
    finalizeSession(session, 2_100);
    expect(visibleCandidates(session).map((candidate) => candidate.url)).toEqual([
      'https://example.test/one.mp4',
      'https://example.test/two.webm',
    ]);
    expect(session.candidates.filter((candidate) => candidate.suppressed)).toHaveLength(200);
  });

  it('оставляет у сменяющегося blob одну актуальную длительность', () => {
    const session = createSession(7, 'https://www.youtube.com/watch?v=1');
    const scan = (url: string, durationSec: number, at: number) => applyBatch(session, {
      pageUrl: 'https://www.youtube.com/watch?v=1',
      frameUrl: 'https://www.youtube.com/watch?v=1',
      hookLate: false,
      documentTitle: 'Ролик',
      hasEmptyMediaElement: false,
      inaccessibleFrames: [],
      observations: [{
        url,
        origin: 'dom',
        via: 'video',
        isBlob: true,
        mse: true,
        fromCurrentSrc: true,
        durationSec,
        width: 1280,
        height: 720,
        title: 'Ролик',
      }],
    }, 0, at);
    scan('blob:https://www.youtube.com/a', 5114, 7_000);
    scan('blob:https://www.youtube.com/b', 3058, 7_100);
    scan('blob:https://www.youtube.com/c', 886, 7_200);
    const visible = visibleCandidates(session);
    expect(visible).toHaveLength(1);
    expect(visible[0]).toMatchObject({ url: 'blob:https://www.youtube.com/c', durationSec: 886 });
  });

  it('помечает прежний ролик прошлой сессией после SPA', () => {
    const session = createSession(3, 'https://example.test/spa');
    applyBatch(session, batch('/old.mp4'), 0, 3_000);
    applySpaNavigation(session, 'https://example.test/spa?v=2');
    applyBatch(session, batch('/new.webm'), 0, 3_100);
    finalizeSession(session, 3_100);
    const archived = session.candidates.find((candidate) => candidate.url?.endsWith('/old.mp4'));
    const active = visibleCandidates(session);
    expect(archived?.archived).toBe(true);
    expect(active).toHaveLength(1);
    expect(active[0]?.url).toBe('https://example.test/new.webm');
  });

  it('помечает 401 и просроченную ссылку и не считает их готовыми', () => {
    const session = createSession(4, 'https://example.test/errors');
    applyNetwork(session, { tabId: 4, frameId: 0, url: 'https://example.test/protected.mp4', httpStatus: 401 }, 4_000);
    applyNetwork(session, { tabId: 4, frameId: 0, url: 'https://example.test/expired.mp4?exp=1000000000', httpStatus: 403, linkExpired: true }, 4_000);
    const diagnostics = finalizeSession(session, 4_000).diagnostics.map((item) => item.code);
    expect(session.candidates.find((candidate) => candidate.url?.includes('protected'))?.validation).toBe('forbidden');
    expect(session.candidates.find((candidate) => candidate.url?.includes('expired'))?.validation).toBe('expired');
    expect(diagnostics).toContain('HTTP_401_403');
    expect(diagnostics).toContain('EXPIRED_LINK');
  });

  it('маскирует секреты в отчёте', () => {
    const session = createSession(5, 'https://example.test/watch?token=supersecret');
    applyBatch(session, {
      ...batch('/media/sample.mp4?token=supersecret'),
      pageUrl: 'https://example.test/watch?token=supersecret',
    }, 0, 5_000);
    const report = buildDiagnosticReport(finalizeSession(session, 5_000));
    expect(reportContainsSecrets(report, ['supersecret'])).toBe(false);
    expect(JSON.stringify(report)).toContain('token=***');
  });
});

describe('метаданные и сигнатуры', () => {
  it('читает JSON-LD VideoObject внутри @graph', () => {
    const parsed = extractVideoMetadata(JSON.stringify({
      '@graph': [{ '@type': 'VideoObject', name: 'Урок', contentUrl: '/a.mp4', duration: 'PT1M2S' }],
    }));
    expect(parsed.videos[0]).toMatchObject({ title: 'Урок', contentUrl: '/a.mp4', durationSec: 62 });
    expect(parseIsoDuration('PT2S')).toBe(2);
  });

  it('отличает MP4, WebM и HTML', () => {
    const mp4 = new Uint8Array(16);
    mp4.set([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70], 0);
    expect(sniffMedia(mp4, 'application/octet-stream').container).toBe('mp4');
    const webm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]);
    expect(sniffMedia(webm).container).toBe('webm');
    const html = new TextEncoder().encode('<!doctype html><html></html>');
    expect(sniffMedia(html, 'text/html').ok).toBe(false);
  });

  it('не пишет «нет видео», когда не открыт чужой iframe', () => {
    const session = createSession(6, 'http://127.0.0.1/page');
    applyBatch(session, {
      pageUrl: 'http://127.0.0.1/page',
      frameUrl: 'http://127.0.0.1/page',
      hookLate: false,
      documentTitle: 'Чужой iframe',
      hasEmptyMediaElement: false,
      inaccessibleFrames: [{ url: 'http://localhost/player', origin: 'http://localhost', reason: 'нет доступа' }],
      observations: [],
    }, 0, 6_000);
    const diagnostics = finalizeSession(session, 6_000).diagnostics;
    expect(diagnostics.some((item) => item.code === 'PERMISSION_REQUIRED' && item.detail.includes('localhost'))).toBe(true);
    expect(diagnostics.some((item) => item.code === 'NO_MEDIA_DOM')).toBe(false);
    expect(buildDiagnostics(session).map((item) => item.code)).not.toContain('NO_MEDIA_DOM');
  });
});

describe('размер, длительность и порядок', () => {
  it('берёт полный размер из Content-Range и игнорирует длину куска', () => {
    expect(fullFileSize(206, 'bytes 0-31/48211', 32)).toBe(48211);
    expect(fullFileSize(206, 'bytes 0-1023/*', 1024)).toBeUndefined();
    expect(fullFileSize(200, undefined, 48211)).toBe(48211);
    expect(fullFileSize(302, undefined, 120)).toBeUndefined();
  });

  it('не заменяет известный размер более коротким фрагментом', () => {
    const session = createSession(7, 'https://example.test/watch');
    applyNetwork(session, { tabId: 7, frameId: 0, url: 'https://example.test/a.mp4', httpStatus: 200, contentLength: 48211 }, 7_000);
    applyNetwork(session, { tabId: 7, frameId: 0, url: 'https://example.test/a.mp4', httpStatus: 206 }, 7_100);
    expect(session.candidates[0]?.contentLength).toBe(48211);
  });

  it('ставит более длинный и более крупный ролик выше', () => {
    const ranked = [
      { durationSec: 12, contentLength: 900, confidence: 95, lastSeenAt: 1 },
      { durationSec: 120, contentLength: 100, confidence: 40, lastSeenAt: 2 },
      { durationSec: 120, contentLength: 5000, confidence: 40, lastSeenAt: 3 },
      { durationSec: undefined, contentLength: 9000, confidence: 90, lastSeenAt: 4 },
    ].sort(compareCandidates);
    expect(ranked.map((item) => item.contentLength)).toEqual([5000, 100, 900, 9000]);
  });

  it('оставляет только последние архивные карточки', () => {
    const session = createSession(3, 'https://example.test/watch');
    for (let index = 0; index < 30; index += 1) {
      session.candidates.push({
        id: `old-${index}`,
        tabId: 3,
        frameId: 0,
        pageUrl: session.pageUrl,
        frameUrl: session.pageUrl,
        url: `blob:https://example.test/${index}`,
        sourceType: 'media-source',
        origins: ['dom'],
        drm: 'none',
        downloadability: 'unsupported',
        validation: 'unverified',
        confidence: 60,
        firstSeenAt: index,
        lastSeenAt: index,
        diagnosticHints: [],
        diagnosticCodes: [],
        archived: true,
        suppressed: false,
        sawCurrentSrc: true,
      } satisfies Candidate);
    }
    finalizeSession(session, 100);
    expect(session.candidates).toHaveLength(24);
    expect(session.candidates.some((candidate) => candidate.id === 'old-0')).toBe(false);
    expect(session.candidates.some((candidate) => candidate.id === 'old-29')).toBe(true);
  });

  it('показывает длительность и размер по-русски', () => {
    expect(formatDuration(2)).toBe('2 с');
    expect(formatDuration(90)).toBe('1:30');
    expect(formatDuration(0)).toBeUndefined();
    expect(formatBytes(512)).toBe('512 Б');
    expect(formatBytes(31 * 1024)).toBe('31 КБ');
    expect(formatBytes(12.5 * 1024 * 1024)).toBe('12,5 МБ');
  });

  it('описывает прогресс скачивания в байтах и процентах', () => {
    expect(describeDownload({ state: 'downloading', bytesReceived: 256 * 1024, totalBytes: 1024 * 1024 })).toMatchObject({
      title: 'Скачивание',
      detail: '256 КБ из 1 МБ · 25%',
      percent: 25,
    });
    expect(describeDownload({ state: 'validating' }).percent).toBeNull();
    expect(describeDownload({ state: 'downloading', bytesReceived: 2048 }).detail).toContain('2 КБ');
  });

  it('стадию очереди показывает своим статусом, а не «Проверяем источник»', () => {
    // Дефект: текст «В очереди…» писался в action, а состояние оставалось
    // validating, и карточка подменяла очередь проверкой источника.
    const queued = describeDownload({ state: 'queued' });
    expect(queued.title).toBe('В очереди');
    expect(queued.title).not.toBe('Проверяем источник');
    expect(queued.percent).toBeNull();
    expect(queued.detail).toContain('в настройках');

    const withLimit = describeDownload({ state: 'queued', action: 'Одновременно качается не больше 1 файла.' });
    expect(withLimit.detail).toBe('Одновременно качается не больше 1 файла.');
  });
});

function batch(url: string) {
  return {
    pageUrl: 'https://example.test/spa',
    frameUrl: 'https://example.test/spa',
    hookLate: false,
    documentTitle: 'SPA',
    hasEmptyMediaElement: false,
    inaccessibleFrames: [],
    observations: [{ url, origin: 'dom' as const, via: 'video', fromCurrentSrc: true }],
  };
}
