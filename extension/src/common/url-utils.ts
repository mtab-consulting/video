const EXPIRY_KEYS = new Set(['exp', 'expires', 'expiry', 'token_exp', 'expire']);

export function resolveHttpUrl(raw: string, base: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /^(?:javascript|mailto|chrome|about|edge|moz-extension|chrome-extension):/i.test(trimmed)) {
    return null;
  }
  if (trimmed.startsWith('blob:') || trimmed.startsWith('data:')) return trimmed;
  try {
    const url = new URL(trimmed, base);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

export function maskUrl(raw: string): string {
  if (!raw) return '';
  if (raw.startsWith('blob:') || raw.startsWith('data:')) {
    return raw.length > 48 ? `${raw.slice(0, 48)}…` : raw;
  }
  try {
    const url = new URL(raw);
    const masked = new URLSearchParams();
    for (const [key] of url.searchParams) masked.append(key, '***');
    url.search = masked.toString();
    return url.href;
  } catch {
    return '[некорректный URL]';
  }
}

export function pathnameOf(raw: string): string {
  try {
    return new URL(raw).pathname;
  } catch {
    return '';
  }
}

export function originOf(raw: string): string | null {
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

export function isExpiredUrl(raw: string, now = Date.now()): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  for (const [key, value] of url.searchParams) {
    if (!EXPIRY_KEYS.has(key.toLowerCase())) continue;
    if (!/^\d{10,13}$/.test(value)) continue;
    const numeric = Number(value);
    const millis = value.length >= 13 ? numeric : numeric * 1000;
    if (millis < now) return true;
  }
  return false;
}

export function safeFilename(name: string, ext: string): string {
  const cleanExt = ext.replace(/^\./, '').toLowerCase().replace(/[^a-z0-9]/g, '') || 'mp4';
  const withoutExt = name.replace(new RegExp(`\\.${cleanExt}$`, 'i'), '');
  const base = withoutExt.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80) || 'video';
  return `${base}.${cleanExt}`;
}

export function extensionFor(url: string, mime = ''): string {
  const path = url.split(/[?#]/, 1)[0] ?? '';
  const match = path.match(/\.([a-z0-9]{2,5})$/i);
  if (match) {
    const ext = match[1].toLowerCase();
    if (!['bin', 'dat', 'php', 'asp', 'aspx'].includes(ext)) return ext;
  }
  const normalized = mime.toLowerCase();
  if (normalized.includes('webm')) return 'webm';
  if (normalized.includes('quicktime')) return 'mov';
  if (normalized.includes('ogg')) return 'ogv';
  if (normalized.includes('mpegurl')) return 'm3u8';
  if (normalized.includes('dash')) return 'mpd';
  if (normalized.includes('audio/mpeg')) return 'mp3';
  if (normalized.includes('mp2t')) return 'ts';
  return 'mp4';
}

export function filenameForAssembled(title: string | undefined, playlistUrl: string, extension: string): string {
  let base = title || 'video';
  try {
    const last = decodeURIComponent(new URL(playlistUrl).pathname.split('/').filter(Boolean).pop() || '');
    if (last) base = last.replace(/\.m3u8$/i, '') || base;
  } catch {
    base = title || 'video';
  }
  return safeFilename(base, extension);
}

export function filenameFor(title: string | undefined, url: string | undefined, mime?: string): string {
  let base = 'video';
  if (url) {
    try {
      const last = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || '');
      if (last) base = last;
    } catch {
      base = title || 'video';
    }
  } else if (title) {
    base = title;
  }
  return safeFilename(base, extensionFor(url || '', mime || ''));
}

export function isWebPageUrl(url: string | undefined): boolean {
  return Boolean(url && /^https?:\/\//i.test(url));
}

export function hostPermissionPattern(originOrPattern: string): string {
  if (originOrPattern.endsWith('/*') || originOrPattern === '<all_urls>') return originOrPattern;
  return `${originOrPattern}/*`;
}
