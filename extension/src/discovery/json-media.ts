import { API_BODY_LIMIT } from '../common/types';
import type { DrmState, RawObservation } from '../common/types';
import { resolveHttpUrl } from '../common/url-utils';
import { classifyUrl } from './url-classifier';

const URL_KEYS = new Set([
  'file',
  'src',
  'url',
  'hls',
  'dash',
  'mpd',
  'manifest',
  'contenturl',
  'streamurl',
  'playlist',
  'source',
]);

const SKIP_KEYS = new Set([
  'key',
  'keys',
  'license',
  'licenseurl',
  'licenserver',
  'token',
  'cookie',
  'authorization',
  'auth',
  'clearkey',
]);

const DRM_MARKER = /widevine|playready|fairplay|com\.widevine|com\.microsoft\.playready|com\.apple\.streamingkeydelivery|edef8ba9-79d6-4ace-a3c8-27dcd51d21ed|"drm"\s*:\s*true/i;

export function extractMediaFromJson(text: string, baseUrl: string): RawObservation[] {
  if (!text || text.length > API_BODY_LIMIT) return [];
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  const found: RawObservation[] = [];
  const seen = new Set<string>();
  walk(data, 0, false, 0);
  return found;

  function walk(value: unknown, depth: number, inheritedDrm: boolean, nodes: number): number {
    if (depth > 8 || found.length >= 40 || nodes > 2000) return nodes;
    if (Array.isArray(value)) {
      const drm = inheritedDrm || valueHasDrm(value);
      let count = nodes + 1;
      for (const item of value) count = walk(item, depth + 1, drm, count);
      return count;
    }
    if (!value || typeof value !== 'object') return nodes + 1;
    const record = value as Record<string, unknown>;
    const drm = inheritedDrm || valueHasDrm(record);
    let count = nodes + 1;
    for (const [key, item] of Object.entries(record)) {
      const lower = key.toLowerCase();
      if (SKIP_KEYS.has(lower)) continue;
      if (typeof item === 'string') {
        if (URL_KEYS.has(lower) || classifyUrl(item).relevant) push(item, drm ? 'confirmed' : 'none');
        continue;
      }
      if (item && typeof item === 'object') count = walk(item, depth + 1, drm, count);
    }
    return count;
  }

  function push(raw: string, drm: DrmState): void {
    const url = resolveHttpUrl(raw, baseUrl);
    if (!url || seen.has(url)) return;
    const classified = classifyUrl(url, '', { origin: 'player-config', via: 'player-config' });
    if (!classified.relevant) return;
    seen.add(url);
    found.push({
      url,
      origin: 'player-config',
      via: 'player-config',
      drm,
    });
  }
}

function valueHasDrm(value: unknown): boolean {
  if (Array.isArray(value)) return value.some((item) => typeof item === 'string' && DRM_MARKER.test(item.slice(0, 200)));
  if (!value || typeof value !== 'object') return false;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (DRM_MARKER.test(key)) return true;
    if (typeof item === 'string' && DRM_MARKER.test(item.slice(0, 200))) return true;
    if (typeof item === 'boolean' && item && /drm/i.test(key)) return true;
  }
  return false;
}
