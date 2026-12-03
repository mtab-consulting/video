import type { DetectionOrigin, Downloadability, SourceType } from '../common/types';

export type UrlKind = 'direct' | 'hls' | 'dash' | 'segment' | 'subtitle' | 'blob' | 'mse' | 'ignore';

export type ClassifyOptions = {
  fromVideoElement?: boolean;
  fromCurrentSrc?: boolean;
  origin?: DetectionOrigin;
  via?: string;
  mse?: boolean;
  isBlob?: boolean;
};

export type Classification = {
  relevant: boolean;
  sourceType: SourceType;
  confidence: number;
  suppressed: boolean;
  downloadability: Downloadability;
  kind: UrlKind;
};

const DIRECT_EXT = /\.(mp4|m4v|mov|webm|ogv|ogg|mp3|m4a|aac)(?=[?#]|$)/i;
const HLS_EXT = /\.m3u8(?=[?#]|$)/i;
const DASH_EXT = /\.mpd(?=[?#]|$)/i;
const SEGMENT_EXT = /\.(ts|m4s|cmfv|cmfa)(?=[?#]|$)/i;
const SUBTITLE_EXT = /\.(vtt|ttml|srt)(?=[?#]|$)/i;

function mimeKind(mime: string): UrlKind | null {
  const value = mime.toLowerCase().split(';', 1)[0]?.trim() ?? '';
  if (!value) return null;
  if (value === 'application/vnd.apple.mpegurl' || value === 'application/x-mpegurl' || value === 'audio/mpegurl' || value === 'application/mpegurl') {
    return 'hls';
  }
  if (value === 'application/dash+xml') return 'dash';
  if (value === 'video/mp2t' || value === 'video/iso.segment') return 'segment';
  if (value.startsWith('video/') || value.startsWith('audio/')) return 'direct';
  if (value === 'text/vtt' || value === 'application/ttml+xml') return 'subtitle';
  return null;
}

function extensionKind(url: string): UrlKind | null {
  if (SEGMENT_EXT.test(url)) return 'segment';
  if (SUBTITLE_EXT.test(url)) return 'subtitle';
  if (HLS_EXT.test(url) || playlistHint(url) === 'hls') return 'hls';
  if (DASH_EXT.test(url) || playlistHint(url) === 'dash') return 'dash';
  if (DIRECT_EXT.test(url)) return 'direct';
  return null;
}

function playlistHint(url: string): 'hls' | 'dash' | null {
  let path = url.toLowerCase();
  let query = '';
  try {
    const parsed = new URL(url);
    path = parsed.pathname.toLowerCase();
    query = parsed.search.toLowerCase();
  } catch {
    /* Сравниваем сырую строку. */
  }
  const haystack = `${path}${query}`;
  if (/m3u8|mpegurl/.test(haystack) || /\/hls\/|type=hls|format=hls/.test(haystack)) return 'hls';
  if (/\.mpd\b|dash\+xml|\/dash\/|type=dash|format=mpd/.test(haystack)) return 'dash';
  return null;
}

function confidenceFor(kind: UrlKind, url: string, mime: string, options: ClassifyOptions): number {
  const videoMime = /^video\//i.test(mime) || /^audio\//i.test(mime);
  const directExt = DIRECT_EXT.test(url);
  if (kind === 'segment') return 15;
  if (kind === 'subtitle') return 20;
  if (kind === 'hls') {
    return options.origin === 'webrequest' || options.origin === 'resource-timing' || options.origin === 'fetch-hook' || options.origin === 'xhr-hook' ? 90 : 86;
  }
  if (kind === 'dash') return 86;
  if (kind === 'mse') return 60;
  if (kind === 'blob') return 50;
  if (kind === 'direct') {
    if (options.via === 'script') return 40;
    if (options.fromCurrentSrc && videoMime) return 95;
    if (options.fromCurrentSrc && directExt) return 90;
    if (options.via === 'jsonld') return 80;
    if (options.origin === 'metadata' || options.via === 'og' || options.via === 'twitter') return 70;
    if (options.fromVideoElement && (directExt || videoMime)) return 90;
    if (options.origin === 'webrequest' && videoMime) return 92;
    if (options.origin === 'webrequest') return 88;
    if (options.origin === 'resource-timing') return 84;
    if (options.via === 'link') return 65;
    if (options.fromVideoElement) return 78;
    return directExt ? 80 : 60;
  }
  return 0;
}

export function classifyUrl(url: string, mime = '', options: ClassifyOptions = {}): Classification {
  const ignore: Classification = {
    relevant: false,
    sourceType: 'unknown',
    confidence: 0,
    suppressed: false,
    downloadability: 'unknown',
    kind: 'ignore',
  };
  if (!url) return ignore;
  if (url.startsWith('data:')) return ignore;
  if (url.startsWith('blob:') || options.isBlob) {
    if (options.mse) {
      return { relevant: true, sourceType: 'media-source', confidence: 60, suppressed: false, downloadability: 'unsupported', kind: 'mse' };
    }
    return { relevant: true, sourceType: 'blob-file', confidence: 50, suppressed: false, downloadability: 'direct', kind: 'blob' };
  }

  const byMime = mimeKind(mime);
  const byExt = extensionKind(url);
  let kind: UrlKind = 'ignore';
  if (byMime === 'hls' || byMime === 'dash' || byMime === 'segment') kind = byMime;
  else if (byExt === 'hls' || byExt === 'dash' || byExt === 'segment' || byExt === 'subtitle') kind = byExt;
  else if (byMime === 'subtitle') kind = 'subtitle';
  else if (byMime === 'direct' || byExt === 'direct') kind = 'direct';
  else if (options.fromVideoElement && /^https?:\/\//i.test(url)) kind = 'direct';
  else return ignore;

  if (options.via === 'script' && kind === 'direct') {
    return {
      relevant: true,
      sourceType: 'direct',
      confidence: 40,
      suppressed: false,
      downloadability: 'direct',
      kind,
    };
  }

  const sourceType: SourceType =
    kind === 'hls' ? 'hls' : kind === 'dash' ? 'dash' : kind === 'direct' ? 'direct' : 'unknown';
  const suppressed = kind === 'segment' || kind === 'subtitle';
  const downloadability: Downloadability = suppressed
    ? 'unsupported'
    : kind === 'hls' || kind === 'dash'
      ? 'assemble'
      : kind === 'direct'
        ? 'direct'
        : 'unknown';

  return {
    relevant: true,
    sourceType,
    confidence: confidenceFor(kind, url, mime, options),
    suppressed,
    downloadability,
    kind,
  };
}
