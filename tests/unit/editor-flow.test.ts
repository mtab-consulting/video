import { describe, expect, it, vi } from 'vitest';
import { inspectStream, isHlsUrl } from '../../shorts-editor/src/stream';
import { framePlacement, publishFileTag, publishFormat } from '../../shorts-editor/src/publish';
import { clampCaptionY, liveCaptions, placeInShort, reorderClips, type ShortItem } from '../../shorts-editor/src/model';
import { gainAt } from '../../shorts-editor/src/audio';
import { editorPageUrl, siteSources } from '../../extension/src/common/site-sources';
import type { Candidate, TabSession } from '../../extension/src/common/types';

describe('форматы публикации', () => {
  it('знает кадры ТикТока, Инстаграма и квадрата', () => {
    expect(publishFormat('vertical')).toMatchObject({ width: 1080, height: 1920 });
    expect(publishFormat('feed')).toMatchObject({ width: 1080, height: 1350 });
    expect(publishFormat('square')).toMatchObject({ width: 1080, height: 1080 });
    expect(publishFormat('original')).toMatchObject({ width: 0, height: 0 });
    expect(publishFormat(undefined).id).toBe('original');
    expect(publishFormat('нет такого').id).toBe('original');
  });

  it('добавляет метку кадра к имени файла', () => {
    expect(publishFileTag(publishFormat('vertical'))).toBe('9x16');
    expect(publishFileTag(publishFormat('feed'))).toBe('4x5');
    expect(publishFileTag(publishFormat('square'))).toBe('1x1');
    expect(publishFileTag(publishFormat('original'))).toBe('');
  });

  it('сдвигает и уменьшает кадр, чтобы в рамку входило больше ролика', () => {
    const centered = framePlacement(1920, 1080, 1080, 1920, 0.5, 0.5, 1);
    expect(centered.height).toBeCloseTo(1920);
    expect(centered.x).toBeCloseTo((1080 - centered.width) / 2);
    const wider = framePlacement(1920, 1080, 1080, 1920, 0.5, 0.5, 0.5);
    expect(wider.width).toBeLessThan(centered.width);
    const left = framePlacement(1920, 1080, 1080, 1920, 0, 0.5, 1);
    expect(left.x).toBeCloseTo(0);
  });
});

describe('поток с сайта', () => {
  it('считает обычный mp4 готовым без запроса плейлиста', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(inspectStream('https://cdn.test/movie.mp4')).resolves.toBe('ok');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(isHlsUrl('https://cdn.test/movie.mp4')).toBe(false);
    expect(isHlsUrl('https://cdn.test/live/index.m3u8?token=1')).toBe(true);
    vi.unstubAllGlobals();
  });

  it('принимает законченный плейлист', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('#EXTM3U\n#EXTINF:4,\nseg.ts\n#EXT-X-ENDLIST\n')));
    await expect(inspectStream('https://cdn.test/vod.m3u8')).resolves.toBe('ok');
    vi.unstubAllGlobals();
  });

  it('отклоняет зашифрованный поток и не идёт за ключом', async () => {
    const fetchMock = vi.fn(async () => new Response('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.test/key"\n#EXTINF:4,\nseg.ts\n#EXT-X-ENDLIST\n'));
    vi.stubGlobal('fetch', fetchMock);
    await expect(inspectStream('https://cdn.test/locked.m3u8')).resolves.toBe('encrypted');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it('считает METHOD=NONE обычным плейлистом', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('#EXTM3U\n#EXT-X-KEY:METHOD=NONE\n#EXTINF:4,\nseg.ts\n#EXT-X-ENDLIST\n')));
    await expect(inspectStream('https://cdn.test/open.m3u8')).resolves.toBe('ok');
    vi.unstubAllGlobals();
  });

  it('отклоняет прямой эфир без конца плейлиста', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('#EXTM3U\n#EXTINF:2,\nseg.ts\n')));
    await expect(inspectStream('https://cdn.test/live.m3u8')).resolves.toBe('live');
    vi.unstubAllGlobals();
  });

  it('смотрит вариант мастер-плейлиста и находит шифрование', async () => {
    const fetchMock = vi.fn(async (input: string) => {
      if (String(input).endsWith('master.m3u8')) {
        return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nmedia/index.m3u8\n');
      }
      return new Response('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="key"\n#EXTINF:1,\na.ts\n#EXT-X-ENDLIST\n');
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(inspectStream('https://cdn.test/master.m3u8')).resolves.toBe('encrypted');
    expect(fetchMock).toHaveBeenCalledWith('https://cdn.test/media/index.m3u8');
    vi.unstubAllGlobals();
  });

  it('не зацикливается, если варианты плейлиста ссылаются друг на друга', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      calls += 1;
      const next = String(input).endsWith('/a.m3u8') ? 'b.m3u8' : 'a.m3u8';
      return new Response(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n${next}\n`);
    }));
    await expect(inspectStream('https://cdn.test/a.m3u8')).resolves.toBe('unread');
    expect(calls).toBeLessThanOrEqual(4);
    vi.unstubAllGlobals();
  });

  it('возвращает unread, если плейлист не прочитался', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('no', { status: 403 })));
    await expect(inspectStream('https://cdn.test/denied.m3u8')).resolves.toBe('unread');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('сеть'); }));
    await expect(inspectStream('https://cdn.test/down.m3u8')).resolves.toBe('unread');
    vi.unstubAllGlobals();
  });
});

describe('нарезка и текст', () => {
  const item: ShortItem = {
    id: 's',
    title: 'Шорт',
    clips: [
      { id: 'a', start: 2, end: 6, volume: 1 },
      { id: 'b', start: 10, end: 14, volume: 0.5 },
    ],
    captions: [
      { id: 'fixed', text: 'Заголовок', start: 1, end: 2, y: 0.2, span: 'all' },
      { id: 'line', text: 'Реплика', start: 1, end: 3, y: 0.8 },
    ],
  };

  it('держит надпись на всю длину шортса и сохраняет тайминг остальных', () => {
    const [fixed, line] = liveCaptions(item);
    expect(fixed).toMatchObject({ start: 0, end: 8, text: 'Заголовок' });
    expect(line).toMatchObject({ start: 1, end: 3, text: 'Реплика' });
  });

  it('перематывает шорт по локальному времени', () => {
    expect(placeInShort(item, 0)).toEqual({ index: 0, sourceTime: 2 });
    expect(placeInShort(item, 5)).toEqual({ index: 1, sourceTime: 11 });
    expect(placeInShort(item, 100)).toEqual({ index: 1, sourceTime: 14 });
  });

  it('меняет порядок фрагмента после середины следующего', () => {
    expect(reorderClips(item.clips, 'a', 6).map((clip) => clip.id)).toEqual(['b', 'a']);
    expect(reorderClips(item.clips, 'a', 1).map((clip) => clip.id)).toEqual(['a', 'b']);
  });

  it('ограничивает высоту текста и громкость на стыке', () => {
    expect(clampCaptionY(undefined)).toBe(0.82);
    expect(clampCaptionY(2)).toBe(1);
    expect(clampCaptionY(-1)).toBe(0);
    const clip = item.clips[0]!;
    expect(gainAt({ ...clip, volume: 0.5 }, 4)).toBeCloseTo(0.5);
    expect(gainAt({ ...clip, volume: 1 }, 2.06)).toBeCloseTo(0.5);
  });
});

describe('ролики для нарезки с сайта', () => {
  it('оставляет прямой файл и сборку, прячет эфир, DRM и архив', () => {
    const session = {
      candidates: [
        candidate({ url: 'https://cdn.test/a.mp4', title: 'Прямой', downloadability: 'direct' }),
        candidate({ url: 'https://cdn.test/b.m3u8', title: 'Поток', downloadability: 'assemble' }),
        candidate({ url: 'https://cdn.test/live.m3u8', title: 'Эфир', downloadability: 'record-only' }),
        candidate({ url: 'https://cdn.test/drm.mp4', title: 'Защита', downloadability: 'direct', drm: 'confirmed' }),
        candidate({ url: 'https://cdn.test/old.mp4', title: 'Старый', downloadability: 'direct', archived: true }),
        candidate({ url: 'https://cdn.test/seg.ts', title: 'Сегмент', downloadability: 'direct', suppressed: true }),
        candidate({ url: 'blob:https://site.test/file', title: 'Память', downloadability: 'direct' }),
      ],
    } as TabSession;
    expect(siteSources(session)).toEqual([
      { url: 'https://cdn.test/a.mp4', title: 'Прямой' },
      { url: 'https://cdn.test/b.m3u8', title: 'Поток' },
    ]);
  });

  it('кладёт адрес источника в ссылку редактора и игнорирует пустой', () => {
    const base = 'chrome-extension://abc/editor/index.html';
    expect(editorPageUrl(base, 'https://cdn.test/a.mp4?x=1'))
      .toBe('chrome-extension://abc/editor/index.html?source=https%3A%2F%2Fcdn.test%2Fa.mp4%3Fx%3D1');
    expect(editorPageUrl(base, '')).toBe(base);
    expect(editorPageUrl(base, '', 'mse')).toBe(`${base}?notice=mse`);
    expect(editorPageUrl(base, 'file:///tmp/a.mp4')).toBe(base);
  });
});

function candidate(patch: Partial<Candidate>): Candidate {
  return {
    id: 'id',
    tabId: 1,
    frameId: 0,
    pageUrl: 'https://site.test/',
    sourceType: 'direct',
    origins: ['webrequest'],
    drm: 'none',
    downloadability: 'direct',
    validation: 'unverified',
    confidence: 1,
    firstSeenAt: 0,
    lastSeenAt: 0,
    diagnosticHints: [],
    diagnosticCodes: [],
    archived: false,
    suppressed: false,
    sawCurrentSrc: false,
    ...patch,
  };
}
