import { describe, expect, it } from 'vitest';
import { WholeFileError } from '../../extension/src/background/whole-file';
import { assembleHls } from '../../extension/src/discovery/hls-assemble';
import { parseHlsPlaylist } from '../../extension/src/discovery/hls-playlist';

describe('сборка HLS', () => {
  it('продолжает byte range и один раз добавляет init', async () => {
    const playlist = parseHlsPlaylist(`#EXTM3U
#EXT-X-MAP:URI="init.mp4"
#EXTINF:1,
#EXT-X-BYTERANGE:4@0
movie.m4s
#EXTINF:1,
#EXT-X-BYTERANGE:4
movie.m4s
#EXT-X-ENDLIST
`, 'https://cdn.test/a/index.m3u8');
    expect(playlist.segments.map((segment) => segment.byteRange)).toEqual([
      { length: 4, start: 0 },
      { length: 4, start: 4 },
    ]);
    expect(playlist.segments[0]?.mapUrl).toBe('https://cdn.test/a/init.mp4');

    const ranges: string[] = [];
    const file = await assembleHls('https://cdn.test/a/index.m3u8', {
      fetchImpl: mock({
        'https://cdn.test/a/index.m3u8': text(playlistText()),
        'https://cdn.test/a/init.mp4': bytes([1, 1]),
        'https://cdn.test/a/movie.m4s': (init) => {
          ranges.push(init?.headers instanceof Headers ? init.headers.get('Range') || '' : '');
          const header = init?.headers instanceof Headers ? init.headers.get('Range') : '';
          return header === 'bytes=0-3' ? bytes([2, 2, 2, 2]) : bytes([3, 3, 3, 3]);
        },
      }),
    });
    expect(ranges.sort()).toEqual(['bytes=0-3', 'bytes=4-7']);
    expect([...file.bytes]).toEqual([1, 1, 2, 2, 2, 2, 3, 3, 3, 3]);
    expect(file.extension).toBe('mp4');
  });

  it('склеивает MPEG-TS по порядку и сохраняет подпись в адресе', async () => {
    const calls: string[] = [];
    const file = await assembleHls('https://cdn.test/a/index.m3u8?token=keepme', {
      fetchImpl: async (input) => {
        const url = String(input);
        calls.push(url);
        if (url.endsWith('index.m3u8?token=keepme')) {
          return text(`#EXTM3U
#EXTINF:1,
seg-0.ts?token=keepme
#EXTINF:1,
seg-1.ts?token=keepme
#EXT-X-ENDLIST
`);
        }
        if (url.endsWith('seg-0.ts?token=keepme')) return bytes([9, 9]);
        if (url.endsWith('seg-1.ts?token=keepme')) return bytes([8, 8]);
        return new Response('missing', { status: 404 });
      },
    });
    expect(calls).toContain('https://cdn.test/a/seg-0.ts?token=keepme');
    expect(calls).toContain('https://cdn.test/a/seg-1.ts?token=keepme');
    expect([...file.bytes]).toEqual([9, 9, 8, 8]);
    expect(file.extension).toBe('ts');
  });

  it('берёт самое высокое качество, пока пользователь не выбрал другое', async () => {
    const seen: string[] = [];
    await assembleHls('https://cdn.test/master.m3u8', {
      fetchImpl: async (input) => {
        const url = String(input);
        seen.push(url);
        if (url.endsWith('master.m3u8')) {
          return text(`#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=100,RESOLUTION=640x360
low.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=900,RESOLUTION=1280x720
hi.m3u8
`);
        }
        return text('#EXTM3U\n#EXTINF:1,\nseg.ts\n#EXT-X-ENDLIST\n');
      },
    });
    expect(seen.some((url) => url.endsWith('/hi.m3u8'))).toBe(true);
    expect(seen.some((url) => url.endsWith('/low.m3u8'))).toBe(false);

    seen.length = 0;
    await assembleHls('https://cdn.test/master.m3u8', {
      variantUrl: 'https://cdn.test/low.m3u8',
      fetchImpl: async (input) => {
        const url = String(input);
        seen.push(url);
        if (url.endsWith('master.m3u8')) {
          return text(`#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=100,RESOLUTION=640x360
low.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=900,RESOLUTION=1280x720
hi.m3u8
`);
        }
        return text('#EXTM3U\n#EXTINF:1,\nseg.ts\n#EXT-X-ENDLIST\n');
      },
    });
    expect(seen.some((url) => url.endsWith('/low.m3u8'))).toBe(true);
    expect(seen.some((url) => url.endsWith('/hi.m3u8'))).toBe(false);
  });

  it('не скачивает ключ и сегменты защищённого плейлиста', async () => {
    const calls: string[] = [];
    const run = assembleHls('https://cdn.test/drm.m3u8', {
      fetchImpl: async (input) => {
        calls.push(String(input));
        return text('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="https://keys.test/secret",KEYFORMAT="com.apple.streamingkeydelivery"\n#EXTINF:1,\na.ts\n#EXT-X-ENDLIST\n');
      },
    });
    await expect(run).rejects.toBeInstanceOf(WholeFileError);
    expect(calls).toEqual(['https://cdn.test/drm.m3u8']);
  });

  it('повторяет сегмент после 503 и отвергает HTML', async () => {
    let attempts = 0;
    const file = await assembleHls('https://cdn.test/retry.m3u8', {
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('retry.m3u8')) return text('#EXTM3U\n#EXTINF:1,\nseg.ts\n#EXT-X-ENDLIST\n');
        attempts += 1;
        if (attempts === 1) return new Response('busy', { status: 503, headers: { 'Retry-After': '0' } });
        return bytes([4]);
      },
    });
    expect([...file.bytes]).toEqual([4]);

    await expect(assembleHls('https://cdn.test/html.m3u8', {
      fetchImpl: async (input) => {
        if (String(input).endsWith('html.m3u8')) return text('#EXTM3U\n#EXTINF:1,\nseg.ts\n#EXT-X-ENDLIST\n');
        return text('<!doctype html><html></html>');
      },
    })).rejects.toThrow(/HTML/);
  });

  it('пишет сегменты в приёмник по порядку, не держа весь ролик ответом', async () => {
    let releaseFirst: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const written: number[][] = [];
    const pending = assembleHls('https://cdn.test/order.m3u8', {
      sink: { write: async (chunk) => { written.push([...chunk]); } },
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('order.m3u8')) return text('#EXTM3U\n#EXTINF:1,\nseg-0.ts\n#EXTINF:1,\nseg-1.ts\n#EXT-X-ENDLIST\n');
        if (url.endsWith('seg-0.ts')) {
          await gate;
          return bytes([1]);
        }
        return bytes([2]);
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    releaseFirst();
    const file = await pending;
    expect(written).toEqual([[1], [2]]);
    expect(file.size).toBe(2);
    expect(file.bytes.byteLength).toBe(0);
  });

  it('записывает скользящее окно без повторов и останавливается по сигналу', async () => {
    const fetches: number[] = [];
    let playlistReads = 0;
    let polls = 0;
    const controller = new AbortController();
    const file = await assembleHls('https://cdn.test/live.m3u8', {
      record: {
        signal: controller.signal,
        intervalMs: 5,
        wait: async () => {
          polls += 1;
          if (polls >= 2) controller.abort();
        },
      },
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('live.m3u8')) {
          const start = 5 + playlistReads;
          playlistReads += 1;
          return text(`#EXTM3U
#EXT-X-TARGETDURATION:2
#EXT-X-MEDIA-SEQUENCE:${start}
#EXTINF:2,
seg-${start}.ts
#EXTINF:2,
seg-${start + 1}.ts
`);
        }
        const sequence = Number(/seg-(\d+)\.ts$/.exec(url)?.[1]);
        fetches.push(sequence);
        return bytes([sequence]);
      },
    });
    expect(fetches).toEqual([5, 6, 7]);
    expect([...file.bytes]).toEqual([5, 6, 7]);
    expect(file.notice).toContain('не с начала эфира');
  });

  it('не запрашивает ключ, если защита появилась во время записи', async () => {
    const calls: string[] = [];
    let reads = 0;
    const controller = new AbortController();
    const run = assembleHls('https://cdn.test/live.m3u8', {
      record: { signal: controller.signal, intervalMs: 1, wait: async () => undefined },
      fetchImpl: async (input) => {
        const url = String(input);
        calls.push(url);
        if (url.endsWith('live.m3u8')) {
          reads += 1;
          if (reads === 1) return text('#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:1\n#EXTINF:1,\nseg-1.ts\n');
          return text('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="https://keys.test/secret",KEYFORMAT="com.apple.streamingkeydelivery"\n#EXTINF:1,\nseg-2.ts\n');
        }
        return bytes([1]);
      },
    });
    await expect(run).rejects.toBeInstanceOf(WholeFileError);
    expect(calls.some((url) => url.includes('keys.test'))).toBe(false);
  });
});

function playlistText(): string {
  return `#EXTM3U
#EXT-X-MAP:URI="init.mp4"
#EXTINF:1,
#EXT-X-BYTERANGE:4@0
movie.m4s
#EXTINF:1,
#EXT-X-BYTERANGE:4
movie.m4s
#EXT-X-ENDLIST
`;
}

function text(body: string): Response {
  return new Response(body, { status: 200, headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
}

function bytes(values: number[]): Response {
  return new Response(new Uint8Array(values), { status: 200 });
}

function mock(routes: Record<string, Response | ((init?: RequestInit) => Response)>): typeof fetch {
  return (async (input, init) => {
    const url = String(input);
    const route = routes[url];
    if (!route) return new Response('missing', { status: 404 });
    return typeof route === 'function' ? route(init) : route;
  }) as typeof fetch;
}
