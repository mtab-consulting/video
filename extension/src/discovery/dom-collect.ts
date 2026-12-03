import { JSON_SCAN_LIMIT } from '../common/types';
import type { InaccessibleFrame, RawObservation, SubtitleTrack } from '../common/types';
import { originOf, resolveHttpUrl } from '../common/url-utils';
import { classifyUrl } from './url-classifier';
import { extractVideoMetadata } from './metadata-parser';

export type DomCollectResult = {
  observations: RawObservation[];
  inaccessibleFrames: InaccessibleFrame[];
  hasEmptyMediaElement: boolean;
  documentTitle: string;
  jsonNotes: string[];
};

const LINK_ATTRIBUTES = ['href', 'data-src', 'data-video', 'data-url', 'data-hls', 'data-file'];

export function collectFromDocument(doc: Document, baseUrl: string): DomCollectResult {
  const observations: RawObservation[] = [];
  const inaccessibleFrames: InaccessibleFrame[] = [];
  const jsonNotes: string[] = [];
  let hasEmptyMediaElement = false;
  const title = doc.title || '';

  const roots: ParentNode[] = [doc];
  const seenRoots = new Set<ParentNode>();
  while (roots.length > 0 && seenRoots.size < 50) {
    const root = roots.pop();
    if (!root || seenRoots.has(root)) continue;
    seenRoots.add(root);
    collectMedia(root, baseUrl, title, observations, (empty) => {
      if (empty) hasEmptyMediaElement = true;
    });
    collectLinks(root, baseUrl, observations);
    collectMeta(root, baseUrl, observations);
    collectJsonLd(root, baseUrl, observations, jsonNotes);
    collectInaccessibleFrames(root, baseUrl, inaccessibleFrames);
    const elements = root.querySelectorAll('*');
    let walked = 0;
    for (const element of elements) {
      if (++walked > 5000) break;
      const shadow = element.shadowRoot;
      if (shadow && !seenRoots.has(shadow)) roots.push(shadow);
    }
  }

  return {
    observations,
    inaccessibleFrames,
    hasEmptyMediaElement,
    documentTitle: title,
    jsonNotes,
  };
}

function collectMedia(
  root: ParentNode,
  baseUrl: string,
  documentTitle: string,
  observations: RawObservation[],
  markEmpty: (empty: boolean) => void,
): void {
  const elements = [...root.querySelectorAll('video, audio')].filter((element): element is HTMLMediaElement => element instanceof HTMLMediaElement);
  const primary = mainPlayer(elements);
  for (const element of elements) {
    const urls = new Set<string>();
    const current = element.currentSrc || '';
    const attr = element.getAttribute('src') || '';
    if (current) urls.add(current);
    if (attr) urls.add(attr);
    for (const source of element.querySelectorAll('source')) {
      const sourceUrl = source.getAttribute('src');
      if (sourceUrl) urls.add(sourceUrl);
    }
    const subtitles = collectTracks(element, baseUrl);
    const poster = element.getAttribute('poster') || undefined;
    const ownTitle = element.getAttribute('title') || '';
    const mediaTitle = ownTitle || (element === primary ? documentTitle : '') || undefined;
    const drm = element.mediaKeys ? 'confirmed' : 'none';
    if (urls.size === 0) {
      markEmpty(true);
      continue;
    }
    for (const raw of urls) {
      const resolved = raw.startsWith('blob:') || raw.startsWith('data:') ? raw : resolveHttpUrl(raw, baseUrl);
      if (!resolved) continue;
      if (resolved.startsWith('blob:') && element !== primary) continue;
      const sourceMime = mimeFromMatchingSource(element, raw);
      observations.push({
        url: resolved,
        origin: 'dom',
        via: element.tagName === 'AUDIO' ? 'audio' : raw === current ? 'video' : 'source',
        mimeType: sourceMime,
        title: mediaTitle,
        poster: poster ? resolveHttpUrl(poster, baseUrl) || poster : undefined,
        durationSec: element.duration > 0 && Number.isFinite(element.duration) ? element.duration : undefined,
        width: element instanceof HTMLVideoElement && element.videoWidth ? element.videoWidth : undefined,
        height: element instanceof HTMLVideoElement && element.videoHeight ? element.videoHeight : undefined,
        fromCurrentSrc: Boolean(current) && (raw === current || resolved === current),
        isBlob: resolved.startsWith('blob:'),
        drm,
        subtitleTracks: subtitles,
      });
    }
  }
}

function mainPlayer(elements: HTMLMediaElement[]): HTMLMediaElement | undefined {
  let best: HTMLMediaElement | undefined;
  let bestScore = -1;
  for (const element of elements) {
    const score = playerScore(element);
    if (score > bestScore) {
      best = element;
      bestScore = score;
    }
  }
  return best;
}

function playerScore(element: HTMLMediaElement): number {
  const main = element.classList.contains('html5-main-video') ? 1_000_000_000 : 0;
  const width = element instanceof HTMLVideoElement ? element.videoWidth : 0;
  const height = element instanceof HTMLVideoElement ? element.videoHeight : 0;
  const duration = Number.isFinite(element.duration) && element.duration > 0 ? 1 : 0;
  return main + width * height + duration;
}

function mimeFromMatchingSource(element: HTMLMediaElement, raw: string): string | undefined {
  for (const source of element.querySelectorAll('source')) {
    const sourceUrl = source.getAttribute('src') || '';
    const type = source.getAttribute('type') || '';
    if (sourceUrl && type && (sourceUrl === raw || raw.endsWith(sourceUrl))) return type;
  }
  return undefined;
}

function collectTracks(element: HTMLMediaElement, baseUrl: string): SubtitleTrack[] {
  const tracks: SubtitleTrack[] = [];
  for (const track of element.querySelectorAll('track')) {
    const raw = track.getAttribute('src');
    if (!raw) continue;
    const url = resolveHttpUrl(raw, baseUrl);
    if (!url) continue;
    tracks.push({
      url,
      language: track.getAttribute('srclang') || undefined,
      label: track.getAttribute('label') || undefined,
      format: 'vtt',
    });
  }
  return tracks;
}

function collectLinks(root: ParentNode, baseUrl: string, observations: RawObservation[]): void {
  const nodes = root.querySelectorAll('a[href], [data-src], [data-video], [data-url], [data-hls], [data-file]');
  let count = 0;
  for (const node of nodes) {
    if (++count > 2000) break;
    if (!(node instanceof Element) || node.closest('video, audio')) continue;
    for (const attribute of LINK_ATTRIBUTES) {
      const raw = node.getAttribute(attribute);
      if (!raw) continue;
      const url = resolveHttpUrl(raw, baseUrl);
      if (!url) continue;
      const classified = classifyUrl(url, '', { via: 'link', origin: 'dom' });
      if (!classified.relevant) continue;
      observations.push({ url, origin: 'dom', via: 'link' });
    }
  }
}

function collectMeta(root: ParentNode, baseUrl: string, observations: RawObservation[]): void {
  const metas = [...root.querySelectorAll('meta[property], meta[name]')];
  const pageTitle = metas.find((meta) => (meta.getAttribute('property') || '').toLowerCase() === 'og:title')?.getAttribute('content') || '';
  for (const meta of metas) {
    const key = (meta.getAttribute('property') || meta.getAttribute('name') || '').toLowerCase();
    const content = meta.getAttribute('content') || '';
    if (!content) continue;
    if (key !== 'og:video' && key !== 'og:video:url' && key !== 'og:video:secure_url' && key !== 'twitter:player:stream') continue;
    const url = resolveHttpUrl(content, baseUrl);
    if (!url) continue;
    observations.push({
      url,
      origin: 'metadata',
      via: key.startsWith('twitter') ? 'twitter' : 'og',
      title: pageTitle || undefined,
    });
  }
}

function collectJsonLd(root: ParentNode, baseUrl: string, observations: RawObservation[], notes: string[]): void {
  for (const script of root.querySelectorAll('script[type="application/ld+json"]')) {
    const text = script.textContent || '';
    if (text.length > JSON_SCAN_LIMIT) {
      notes.push('Пропущен JSON-LD больше 2 МБ.');
      continue;
    }
    const extracted = extractVideoMetadata(text);
    if (extracted.skipped === 'json-invalid') notes.push('JSON-LD не разобран: некорректный JSON.');
    for (const video of extracted.videos) {
      if (!video.contentUrl) continue;
      const url = resolveHttpUrl(video.contentUrl, baseUrl);
      if (!url) continue;
      const embed = video.embedUrl ? resolveHttpUrl(video.embedUrl, baseUrl) : null;
      observations.push({
        url,
        origin: 'metadata',
        via: 'jsonld',
        title: video.title,
        poster: video.poster ? resolveHttpUrl(video.poster, baseUrl) || undefined : undefined,
        durationSec: video.durationSec,
      });
      if (embed && classifyUrl(embed).relevant) {
        observations.push({ url: embed, origin: 'metadata', via: 'jsonld', title: video.title });
      }
    }
  }
}

function collectInaccessibleFrames(root: ParentNode, baseUrl: string, frames: InaccessibleFrame[]): void {
  let pageOrigin = '';
  try {
    pageOrigin = new URL(baseUrl).origin;
  } catch {
    pageOrigin = '';
  }
  for (const frame of root.querySelectorAll('iframe, frame')) {
    if (!(frame instanceof HTMLElement)) continue;
    const raw = frame.getAttribute('src') || '';
    if (!raw || raw.startsWith('about:') || raw.startsWith('javascript:')) continue;
    const resolved = resolveHttpUrl(raw, baseUrl);
    if (!resolved) continue;
    const origin = originOf(resolved);
    if (!origin || origin === pageOrigin) continue;
    let accessible = false;
    try {
      accessible = (frame as HTMLIFrameElement).contentDocument != null;
    } catch {
      accessible = false;
    }
    if (accessible) continue;
    frames.push({
      url: resolved,
      origin,
      reason: 'Документ фрейма недоступен из родительской страницы.',
    });
  }
}
