import type { AudioTrack, DrmState, SubtitleTrack, Variant } from '../common/types';
import { resolveHttpUrl } from '../common/url-utils';

export type HlsByteRange = { length: number; start?: number };

export type HlsSegment = {
  url: string;
  duration: number;
  sequence: number;
  byteRange?: HlsByteRange;
  mapUrl?: string;
  mapByteRange?: HlsByteRange;
  /** Сегмент идёт после EXT-X-DISCONTINUITY: метки времени могут скакнуть. */
  discontinuity?: boolean;
};

export type PlaylistParse = {
  kind: 'master' | 'media' | 'unknown';
  variants: Variant[];
  audioTracks: AudioTrack[];
  subtitles: SubtitleTrack[];
  drm: DrmState;
  live: boolean;
  ended: boolean;
  fragmented: boolean;
  segmentCount: number;
  durationSec?: number;
  targetDurationSec?: number;
  /** EXT-X-MEDIA-SEQUENCE первой записи: по нему видно сдвиг окна живой записи. */
  mediaSequence?: number;
  /** Счётчик EXT-X-DISCONTINUITY-SEQUENCE: смена означает разрыв непрерывности. */
  discontinuitySequence?: number;
  segments: HlsSegment[];
};

const DRM_MARKER = /widevine|playready|fairplay|com\.widevine|com\.microsoft\.playready|com\.apple\.streamingkeydelivery|edef8ba9-79d6-4ace-a3c8-27dcd51d21ed/i;

export function parseHlsPlaylist(text: string, baseUrl: string): PlaylistParse {
  const empty: PlaylistParse = {
    kind: 'unknown',
    variants: [],
    audioTracks: [],
    subtitles: [],
    drm: 'none',
    live: false,
    ended: false,
    fragmented: false,
    segmentCount: 0,
    segments: [],
  };
  if (!text.includes('#EXTM3U')) return empty;

  const variants: Variant[] = [];
  const audioTracks: AudioTrack[] = [];
  const subtitles: SubtitleTrack[] = [];
  const segments: HlsSegment[] = [];
  const seen = new Set<string>();
  let drm: DrmState = 'none';
  let ended = false;
  let fragmented = false;
  let durationSec = 0;
  let sawInf = false;
  let pending: Map<string, string> | null = null;
  let expectingSegment = false;
  let pendingDuration = 0;
  let pendingByteRange: HlsByteRange | undefined;
  let pendingDiscontinuity = false;
  let discontinuitySeen = 0;
  let discontinuitySequence = 0;
  let byteCursor = 0;
  let nextSequence = 0;
  let sequenceStart = 0;
  let targetDurationSec: number | undefined;
  let currentMap: { url: string; byteRange?: HlsByteRange } | undefined;
  let mediaSequenceStated = false;

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('#EXT-X-STREAM-INF:')) {
      pending = parseAttributes(trimmed);
      sawInf = true;
      expectingSegment = false;
      continue;
    }
    if (trimmed.startsWith('#EXT-X-MEDIA:')) {
      collectRendition(trimmed, baseUrl, audioTracks, subtitles);
      continue;
    }
    if (trimmed.startsWith('#EXT-X-KEY:')) {
      drm = mergeKey(drm, parseAttributes(trimmed));
      continue;
    }
    if (trimmed.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributes(trimmed);
      const uri = attrs.get('URI');
      const resolved = uri ? resolveHttpUrl(uri, baseUrl) : null;
      fragmented = true;
      if (resolved) {
        const range = attrs.get('BYTERANGE');
        currentMap = { url: resolved, byteRange: range ? parseByteRange(range) : undefined };
      }
      continue;
    }
    if (trimmed.startsWith('#EXT-X-TARGETDURATION:')) {
      const value = Number(trimmed.slice(trimmed.indexOf(':') + 1));
      if (Number.isFinite(value) && value > 0) targetDurationSec = value;
      continue;
    }
    if (trimmed.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      const value = Number(trimmed.slice(trimmed.indexOf(':') + 1));
      if (Number.isFinite(value) && value >= 0) {
        nextSequence = value;
        sequenceStart = value;
        mediaSequenceStated = true;
      }
      continue;
    }
    if (trimmed.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')) {
      const value = Number(trimmed.slice(trimmed.indexOf(':') + 1));
      if (Number.isFinite(value) && value >= 0) discontinuitySequence = value;
      continue;
    }
    if (trimmed.startsWith('#EXT-X-DISCONTINUITY')) {
      pendingDiscontinuity = true;
      discontinuitySeen += 1;
      continue;
    }
    if (trimmed.startsWith('#EXT-X-BYTERANGE:')) {
      pendingByteRange = parseByteRange(trimmed.slice(trimmed.indexOf(':') + 1));
      continue;
    }
    if (trimmed.startsWith('#EXTINF')) {
      expectingSegment = true;
      const duration = Number(trimmed.slice(trimmed.indexOf(':') + 1).split(',')[0]);
      pendingDuration = Number.isFinite(duration) && duration > 0 ? duration : 0;
      if (pendingDuration > 0) durationSec += pendingDuration;
      continue;
    }
    if (trimmed.startsWith('#EXT-X-ENDLIST')) {
      ended = true;
      continue;
    }
    if (trimmed.startsWith('#')) continue;

    const resolved = resolveHttpUrl(trimmed, baseUrl);
    if (!resolved) {
      pending = null;
      expectingSegment = false;
      continue;
    }
    if (pending) {
      variants.push(variantFrom(pending, resolved, variants.length));
      pending = null;
      pendingByteRange = undefined;
      expectingSegment = false;
      continue;
    }
    if (expectingSegment || pendingByteRange) {
      const range = materializeRange(pendingByteRange, byteCursor);
      if (range) byteCursor = range.start + range.length;
      const sequence = nextSequence;
      nextSequence += 1;
      const key = `${sequence}\u001f${resolved}\u001f${range?.start ?? ''}\u001f${range?.length ?? ''}`;
      if (!seen.has(key)) {
        seen.add(key);
        segments.push({
          url: resolved,
          duration: pendingDuration,
          sequence,
          byteRange: range,
          mapUrl: currentMap?.url,
          mapByteRange: currentMap?.byteRange,
          discontinuity: pendingDiscontinuity || undefined,
        });
      }
      pendingDiscontinuity = false;
      expectingSegment = false;
      pendingByteRange = undefined;
      pendingDuration = 0;
    }
  }

  const kind = sawInf || variants.length > 0 ? 'master' : segments.length > 0 || fragmented ? 'media' : 'unknown';
  const live = kind === 'media' && !ended && segments.length > 0;
  return {
    kind,
    variants,
    audioTracks,
    subtitles,
    drm,
    live,
    ended,
    fragmented,
    segmentCount: segments.length,
    durationSec: durationSec > 0 ? durationSec : undefined,
    targetDurationSec,
    mediaSequence: mediaSequenceStated ? sequenceStart : segments[0]?.sequence,
    discontinuitySequence: discontinuitySeen > 0 || discontinuitySequence > 0 ? discontinuitySequence + discontinuitySeen : undefined,
    segments,
  };
}

function materializeRange(range: HlsByteRange | undefined, cursor: number): { length: number; start: number } | undefined {
  if (!range) return undefined;
  const start = range.start ?? cursor;
  return { length: range.length, start };
}

function parseByteRange(raw: string): HlsByteRange | undefined {
  const match = /(\d+)(?:@(\d+))?/.exec(raw.trim());
  if (!match) return undefined;
  const length = Number(match[1]);
  if (!Number.isFinite(length) || length <= 0) return undefined;
  return match[2] != null ? { length, start: Number(match[2]) } : { length };
}

function collectRendition(line: string, baseUrl: string, audioTracks: AudioTrack[], subtitles: SubtitleTrack[]): void {
  const attrs = parseAttributes(line);
  const uri = attrs.get('URI');
  const resolved = uri ? resolveHttpUrl(uri, baseUrl) : null;
  const type = (attrs.get('TYPE') || '').toUpperCase();
  if (type === 'AUDIO') {
    audioTracks.push({
      url: resolved ?? undefined,
      language: attrs.get('LANGUAGE'),
      label: attrs.get('NAME'),
      channels: attrs.get('CHANNELS'),
    });
  }
  if (type === 'SUBTITLES' && resolved) {
    subtitles.push({
      url: resolved,
      language: attrs.get('LANGUAGE'),
      label: attrs.get('NAME'),
      format: 'hls',
    });
  }
}

function variantFrom(attrs: Map<string, string>, url: string, index: number): Variant {
  const resolution = attrs.get('RESOLUTION') || '';
  const [widthText, heightText] = resolution.split('x');
  const width = positive(widthText);
  const height = positive(heightText);
  const bandwidth = positive(attrs.get('BANDWIDTH'));
  return {
    id: `variant-${index + 1}`,
    url,
    width,
    height,
    bandwidth,
    codecs: attrs.get('CODECS'),
    audioGroup: attrs.get('AUDIO'),
    subtitleGroup: attrs.get('SUBTITLES'),
    label: height ? `${height}p` : undefined,
  };
}

function mergeKey(current: DrmState, attrs: Map<string, string>): DrmState {
  const method = (attrs.get('METHOD') || '').toUpperCase();
  const format = `${attrs.get('KEYFORMAT') || ''} ${attrs.get('URI') || ''}`;
  if (method === 'SAMPLE-AES' || method === 'SAMPLE-AES-CTR' || DRM_MARKER.test(format)) return 'confirmed';
  if (method === 'AES-128' || (method && method !== 'NONE')) return current === 'confirmed' ? current : 'suspected';
  return current;
}

function parseAttributes(line: string): Map<string, string> {
  const map = new Map<string, string>();
  const body = line.slice(line.indexOf(':') + 1);
  let index = 0;
  while (index < body.length) {
    while (body[index] === ',' || body[index] === ' ') index += 1;
    if (index >= body.length) break;
    const eq = body.indexOf('=', index);
    if (eq < 0) break;
    const name = body.slice(index, eq).trim().toUpperCase();
    index = eq + 1;
    let value = '';
    if (body[index] === '"') {
      index += 1;
      const end = body.indexOf('"', index);
      value = body.slice(index, end < 0 ? body.length : end);
      index = end < 0 ? body.length : end + 1;
    } else {
      const end = body.indexOf(',', index);
      value = body.slice(index, end < 0 ? body.length : end).trim();
      index = end < 0 ? body.length : end;
    }
    if (name) map.set(name, value);
  }
  return map;
}

function positive(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : undefined;
}
