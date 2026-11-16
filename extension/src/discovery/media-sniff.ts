export type SniffResult = {
  ok: boolean;
  container?: string;
  mime?: string;
  reason: string;
  looksLikeHtml: boolean;
};

function startsWith(bytes: Uint8Array, text: string): boolean {
  if (bytes.length < text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

export function sniffMedia(bytes: Uint8Array, mime = ''): SniffResult {
  const normalized = mime.toLowerCase().split(';', 1)[0]?.trim() ?? '';
  const head = new TextDecoder().decode(bytes.slice(0, 64)).trim().toLowerCase();
  const looksLikeHtml = head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('<head') || head.startsWith('<body');
  if (looksLikeHtml) {
    return {
      ok: false,
      looksLikeHtml: true,
      reason: 'Сервер вернул HTML-страницу вместо видеофайла. Скачивание остановлено, чтобы не сохранить страницу под видом ролика.',
    };
  }
  if (bytes.length >= 8 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    return { ok: true, container: 'mp4', mime: normalized.startsWith('audio/') ? normalized : 'video/mp4', looksLikeHtml: false, reason: 'Найдена сигнатура ISO BMFF (ftyp).' };
  }
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return { ok: true, container: 'webm', mime: 'video/webm', looksLikeHtml: false, reason: 'Найдена сигнатура EBML/WebM.' };
  }
  if (startsWith(bytes, 'OggS')) {
    return { ok: true, container: 'ogg', mime: 'video/ogg', looksLikeHtml: false, reason: 'Найдена сигнатура OggS.' };
  }
  if (startsWith(bytes, 'ID3') || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) {
    return { ok: true, container: 'audio', mime: normalized || 'audio/mpeg', looksLikeHtml: false, reason: 'Найдена сигнатура аудио MPEG/ID3.' };
  }
  if (bytes.length >= 188 && bytes[0] === 0x47) {
    return { ok: true, container: 'mpegts', mime: 'video/mp2t', looksLikeHtml: false, reason: 'Найдена сигнатура MPEG-TS.' };
  }
  if (head.startsWith('#extm3u')) {
    return { ok: true, container: 'hls', mime: 'application/vnd.apple.mpegurl', looksLikeHtml: false, reason: 'Текст начинается с #EXTM3U.' };
  }
  if (head.includes('<mpd') || head.includes('urn:mpeg:dash')) {
    return { ok: true, container: 'dash', mime: 'application/dash+xml', looksLikeHtml: false, reason: 'Текст похож на MPD.' };
  }
  if (head.startsWith('{') || head.startsWith('[')) {
    return { ok: false, looksLikeHtml: false, reason: 'Ответ похож на JSON, а не на медиаконтейнер.' };
  }
  if (normalized.startsWith('video/') || normalized.startsWith('audio/') || normalized === 'application/vnd.apple.mpegurl' || normalized === 'application/dash+xml') {
    if (bytes.length === 0) {
      return { ok: false, looksLikeHtml: false, reason: 'Ответ пустой, хотя Content-Type указывает на медиа.' };
    }
    return {
      ok: true,
      container: normalized,
      mime: normalized,
      looksLikeHtml: false,
      reason: `Content-Type ${normalized} указывает на медиа, отдельная сигнатура не распознана.`,
    };
  }
  return {
    ok: false,
    looksLikeHtml: false,
    reason: 'Не удалось подтвердить, что ответ является видеофайлом.',
  };
}

export async function readPrefix(response: Response, maxBytes: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) {
    const buffered = new Uint8Array(await response.arrayBuffer());
    return buffered.slice(0, maxBytes);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const step = await reader.read();
      if (step.done) break;
      chunks.push(step.value);
      total += step.value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const merged = new Uint8Array(Math.min(total, maxBytes));
  let offset = 0;
  for (const chunk of chunks) {
    const slice = chunk.subarray(0, merged.length - offset);
    merged.set(slice, offset);
    offset += slice.length;
    if (offset >= merged.length) break;
  }
  return merged;
}

export function totalFromContentRange(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const match = /\/(\d+)\s*$/.exec(value);
  if (!match) return undefined;
  const total = Number(match[1]);
  return Number.isFinite(total) && total > 0 ? total : undefined;
}

export function fullFileSize(status: number | undefined, contentRange: string | undefined, contentLength: string | number | undefined): number | undefined {
  const total = totalFromContentRange(contentRange);
  if (total) return total;
  if (contentRange || status === 206 || status === 416 || (status != null && status >= 300 && status < 400)) return undefined;
  const length = typeof contentLength === 'number' ? contentLength : Number(contentLength);
  return Number.isFinite(length) && length > 0 ? length : undefined;
}

export function contentLengthOf(headers: Headers, status?: number): number | undefined {
  return fullFileSize(status, headers.get('content-range') || undefined, headers.get('content-length') || undefined);
}
