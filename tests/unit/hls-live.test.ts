import { describe, expect, it } from 'vitest';
import { parseHlsPlaylist } from '../../extension/src/discovery/hls-playlist';
import { LiveWindowTracker, freshSegments, liveNotice, pollIntervalMs, segmentKey } from '../../extension/src/discovery/hls-live';

function playlist(start: number, count: number, extra: string[] = []): string {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:2', `#EXT-X-MEDIA-SEQUENCE:${start}`];
  lines.push(...extra);
  for (let index = 0; index < count; index += 1) lines.push('#EXTINF:2.0,', `seg-${start + index}.ts`);
  return lines.join('\n');
}

describe('догрузка живого HLS', () => {
  it('берёт только новые сегменты и не дублирует уже скачанные', () => {
    const first = parseHlsPlaylist(playlist(10, 3), 'https://cdn.test/live.m3u8');
    const tracker = new LiveWindowTracker();
    expect(tracker.pending(first.segments).map((segment) => segment.sequence)).toEqual([10, 11, 12]);
    tracker.mark(tracker.pending(first.segments));

    // Следующее окно повторно отдаёт 11 и 12 — они не должны попасть второй раз.
    const second = parseHlsPlaylist(playlist(11, 3), 'https://cdn.test/live.m3u8');
    expect(tracker.pending(second.segments).map((segment) => segment.sequence)).toEqual([13]);
    tracker.mark(tracker.pending(second.segments));
    expect(tracker.size).toBe(4);
  });

  it('дедуплицирует повтор внутри одного плейлиста', () => {
    // Плеер иногда повторяет строку сегмента; номер и адрес одинаковые.
    const segments = [
      { url: 'https://cdn.test/seg-1.ts', duration: 2, sequence: 1 },
      { url: 'https://cdn.test/seg-1.ts', duration: 2, sequence: 1 },
    ];
    expect(freshSegments(segments, new Set())).toHaveLength(1);
  });

  it('считает длительность по EXTINF записанных сегментов', () => {
    const tracker = new LiveWindowTracker();
    const first = parseHlsPlaylist(playlist(1, 3), 'https://cdn.test/live.m3u8');
    tracker.mark(tracker.pending(first.segments));
    expect(tracker.snapshot().durationSec).toBe(6);
    const second = parseHlsPlaylist(playlist(4, 2), 'https://cdn.test/live.m3u8');
    tracker.mark(tracker.pending(second.segments));
    expect(tracker.snapshot().durationSec).toBe(10);
  });

  it('замечает сдвиг окна и попадание в пропуск', () => {
    const tracker = new LiveWindowTracker();
    tracker.mark(parseHlsPlaylist(playlist(10, 3), 'https://cdn.test/live.m3u8').segments);
    // Окно ушло вперёд: следующее доступное — 20, 11..19 уже нет.
    const jumped = parseHlsPlaylist(playlist(20, 2), 'https://cdn.test/live.m3u8');
    const note = tracker.mark(tracker.pending(jumped.segments));
    expect(note.gap).toBe(true);
    expect(tracker.snapshot().gaps).toBe(1);
    expect(liveNotice(tracker.snapshot())).toContain('пропуск');
  });

  it('отмечает смену непрерывности по EXT-X-DISCONTINUITY и его счётчику', () => {
    const tracker = new LiveWindowTracker();
    tracker.mark(parseHlsPlaylist(playlist(1, 2), 'https://cdn.test/live.m3u8').segments, 0);
    const withBreak = parseHlsPlaylist(
      playlist(3, 2, ['#EXT-X-DISCONTINUITY-SEQUENCE:1', '#EXT-X-DISCONTINUITY']),
      'https://cdn.test/live.m3u8',
    );
    expect(withBreak.segments[0]?.discontinuity).toBe(true);
    tracker.mark(tracker.pending(withBreak.segments), withBreak.discontinuitySequence);
    const snapshot = tracker.snapshot();
    expect(snapshot.discontinuities).toBeGreaterThan(0);
    expect(liveNotice(snapshot)).toContain('непрерывности');
  });

  it('смена EXT-X-MEDIA-SEQUENCE не мешает продолжить запись по порядку', () => {
    const segments = parseHlsPlaylist(playlist(500, 2), 'https://cdn.test/live.m3u8').segments;
    expect(parseHlsPlaylist(playlist(500, 2), 'https://cdn.test/live.m3u8').mediaSequence).toBe(500);
    expect(segmentKey(segments[0]!)).toContain('500');
    expect(segmentKey(segments[1]!)).toContain('501');
  });

  it('считает интервал опроса по target duration, но не чаще раза в секунду', () => {
    expect(pollIntervalMs(2)).toBe(1000);
    expect(pollIntervalMs(6)).toBe(3000);
    expect(pollIntervalMs(undefined)).toBe(1000);
  });
});
