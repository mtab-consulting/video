export function isHlsUrl(url: string): boolean {
  try {
    const path = new URL(url).pathname.toLowerCase();
    return path.endsWith('.m3u8') || path.endsWith('.m3u');
  } catch {
    return /\.m3u8?(\?|$)/i.test(url);
  }
}

export async function inspectStream(url: string, seen: Set<string> = new Set()): Promise<'ok' | 'encrypted' | 'live' | 'unread'> {
  if (!isHlsUrl(url)) return 'ok';
  if (seen.has(url) || seen.size > 3) return 'unread';
  seen.add(url);
  const text = await readPlaylist(url);
  if (text == null) return 'unread';
  if (hasKey(text)) return 'encrypted';
  const variant = firstVariant(text, url);
  if (variant && variant !== url) return inspectStream(variant, seen);
  if (!text.includes('#EXT-X-ENDLIST') && text.includes('#EXTINF')) return 'live';
  return 'ok';
}

async function readPlaylist(url: string): Promise<string | null> {
  try {
    const response = await fetch(url);
    if (!response.ok || !response.body) return null;
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    const cap = 1_000_000;
    while (total < cap) {
      const step = await reader.read();
      if (step.done) break;
      chunks.push(step.value);
      total += step.value.byteLength;
    }
    await reader.cancel().catch(() => undefined);
    if (total >= cap) return null;
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

function hasKey(text: string): boolean {
  return /#EXT-X-KEY:(?![^\n]*METHOD=NONE)/i.test(text);
}

function firstVariant(text: string, base: string): string | null {
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index]?.startsWith('#EXT-X-STREAM-INF')) continue;
    const next = lines[index + 1];
    if (!next || next.startsWith('#')) continue;
    try {
      return new URL(next, base).href;
    } catch {
      return null;
    }
  }
  return null;
}
