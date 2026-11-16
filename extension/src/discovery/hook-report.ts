import { API_BODY_LIMIT } from '../common/types';
import type { RawObservation } from '../common/types';
import { resolveHttpUrl } from '../common/url-utils';
import { parseHlsPlaylist } from './hls-playlist';
import { extractMediaFromJson } from './json-media';
import { classifyUrl } from './url-classifier';

export type HookInput = {
  via: 'fetch' | 'xhr';
  url: string;
  pageUrl: string;
  mime?: string;
  status?: number;
  text?: string;
};

export function observationsFromHook(input: HookInput): RawObservation[] {
  const pageUrl = input.pageUrl || input.url;
  const requestUrl = resolveHttpUrl(input.url, pageUrl);
  if (!requestUrl) return [];
  const origin = input.via === 'xhr' ? 'xhr-hook' : 'fetch-hook';
  const text = typeof input.text === 'string' ? input.text.slice(0, API_BODY_LIMIT) : '';
  const mime = input.mime?.split(';', 1)[0]?.trim();
  const found: RawObservation[] = [];

  if (classifyUrl(requestUrl, mime, { origin }).relevant) {
    const observation: RawObservation = {
      url: requestUrl,
      origin,
      via: input.via,
      mimeType: mime,
      httpStatus: usableStatus(input.status),
    };
    if (text.includes('#EXTM3U')) {
      const playlist = parseHlsPlaylist(text, requestUrl);
      if (playlist.kind !== 'unknown') {
        observation.variants = playlist.variants;
        observation.audioTracks = playlist.audioTracks;
        observation.subtitleTracks = playlist.subtitles;
        observation.drm = playlist.drm;
        observation.live = playlist.live;
        if (playlist.kind === 'media' && playlist.ended && playlist.durationSec) observation.durationSec = playlist.durationSec;
      }
    } else if (/dash\+xml/i.test(mime || '') || /\.mpd(?=[?#]|$)/i.test(requestUrl) || /<MPD[\s>]/i.test(text)) {
      if (/ContentProtection/i.test(text)) observation.drm = 'confirmed';
    }
    found.push(observation);
  }

  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    for (const item of extractMediaFromJson(text, requestUrl)) {
      item.extraOrigins = [origin];
      found.push(item);
    }
  }
  return found;
}

function usableStatus(status: number | undefined): number | undefined {
  if (status == null || !Number.isFinite(status) || status < 200 || status >= 300) return status && status >= 400 ? status : undefined;
  return status;
}
