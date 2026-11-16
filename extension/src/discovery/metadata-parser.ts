import { JSON_SCAN_LIMIT } from '../common/types';

export type VideoMetadata = {
  contentUrl?: string;
  embedUrl?: string;
  title?: string;
  poster?: string;
  durationSec?: number;
};

export function parseIsoDuration(value: string): number | undefined {
  const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(value.trim());
  if (!match) return undefined;
  const days = Number(match[1] || 0);
  const hours = Number(match[2] || 0);
  const minutes = Number(match[3] || 0);
  const seconds = Number(match[4] || 0);
  if (![days, hours, minutes, seconds].some((part) => part > 0)) return undefined;
  return days * 86400 + hours * 3600 + minutes * 60 + seconds;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function typeNames(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  return [];
}

function isVideoObject(types: string[]): boolean {
  return types.some((type) => type === 'VideoObject' || type.endsWith('/VideoObject') || type.endsWith(':VideoObject'));
}

export function extractVideoMetadata(text: string): { videos: VideoMetadata[]; skipped?: string } {
  if (text.length > JSON_SCAN_LIMIT) return { videos: [], skipped: 'json-too-large' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { videos: [], skipped: 'json-invalid' };
  }
  const videos: VideoMetadata[] = [];
  walk(parsed, videos, 0);
  return { videos };
}

function walk(node: unknown, videos: VideoMetadata[], depth: number): void {
  if (depth > 8 || node == null || videos.length > 100) return;
  if (Array.isArray(node)) {
    for (const item of node.slice(0, 200)) walk(item, videos, depth + 1);
    return;
  }
  if (typeof node !== 'object') return;
  const record = node as Record<string, unknown>;
  if (isVideoObject(typeNames(record['@type']))) {
    const thumbnail = record.thumbnailUrl;
    videos.push({
      contentUrl: asString(record.contentUrl),
      embedUrl: asString(record.embedUrl),
      title: asString(record.name),
      poster: asString(thumbnail) || (Array.isArray(thumbnail) ? asString(thumbnail[0]) : undefined),
      durationSec: asString(record.duration) ? parseIsoDuration(String(record.duration)) : undefined,
    });
  }
  for (const value of Object.values(record)) {
    if (value && typeof value === 'object') walk(value, videos, depth + 1);
  }
}
