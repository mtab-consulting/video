export type Clip = {
  id: string;
  start: number;
  end: number;
  volume: number;
  focusX?: number;
  focusY?: number;
  zoom?: number;
};

export type Caption = {
  id: string;
  text: string;
  start: number;
  end: number;
  y: number;
  span?: 'all';
};

export type Sticker = {
  href: string;
  x: number;
  y: number;
  scale: number;
  aspect: number;
};

export type ShortItem = {
  id: string;
  title: string;
  clips: Clip[];
  captions: Caption[];
  sticker?: Sticker;
};

export const MIN_CLIP = 0.3;
export const MAX_SHORTS = 12;

export function clipLength(clip: Clip): number {
  return Math.max(0, clip.end - clip.start);
}

export function shortLength(item: ShortItem): number {
  return item.clips.reduce((sum, clip) => sum + clipLength(clip), 0);
}

export function clampCaptionY(value: number | undefined): number {
  if (value == null || !Number.isFinite(value)) return 0.82;
  return Math.max(0, Math.min(1, value));
}

export function liveCaptions(item: ShortItem): Caption[] {
  const length = Math.max(shortLength(item), 0);
  return item.captions.flatMap((caption) => {
    if (!caption.text.trim()) return [];
    if (caption.span === 'all') return [{ ...caption, start: 0, end: Math.max(length, 0.2) }];
    const start = Math.max(0, Math.min(caption.start, length));
    const end = Math.max(start, Math.min(caption.end, length));
    if (end - start < 0.05) return [];
    return [{ ...caption, start, end }];
  });
}

export function clampVolume(value: number | undefined): number {
  if (value == null || !Number.isFinite(value)) return 1;
  return Math.max(0, Math.min(1, value));
}

export function reorderClips(clips: Clip[], clipId: string, localTime: number): Clip[] {
  const clip = clips.find((entry) => entry.id === clipId);
  if (!clip) return clips;
  const rest = clips.filter((entry) => entry.id !== clipId);
  let cursor = 0;
  let index = rest.length;
  for (let position = 0; position < rest.length; position += 1) {
    const width = clipLength(rest[position]!);
    if (localTime < cursor + width / 2) {
      index = position;
      break;
    }
    cursor += width;
  }
  const next = rest.slice();
  next.splice(index, 0, clip);
  return next;
}

export function placeInShort(item: ShortItem, localTime: number): { index: number; sourceTime: number } | null {
  if (item.clips.length === 0) return null;
  const total = shortLength(item);
  let time = Math.max(0, Math.min(total, localTime));
  let cursor = 0;
  for (let index = 0; index < item.clips.length; index += 1) {
    const clip = item.clips[index]!;
    const length = clipLength(clip);
    const last = index === item.clips.length - 1;
    if (time < cursor + length || last) {
      const into = Math.min(length, Math.max(0, time - cursor));
      return { index, sourceTime: clip.start + into };
    }
    cursor += length;
  }
  return null;
}

export function localTimeAt(item: ShortItem, clipIndex: number, sourceTime: number): number {
  let local = 0;
  for (let index = 0; index < clipIndex; index += 1) local += clipLength(item.clips[index]!);
  const clip = item.clips[clipIndex];
  if (!clip) return local;
  return local + Math.min(clipLength(clip), Math.max(0, sourceTime - clip.start));
}

export function captionsAt(captions: Caption[], localTime: number): Caption[] {
  return captions.filter((caption) => localTime >= caption.start && localTime < caption.end && caption.text.trim());
}

export function newId(): string {
  return crypto.randomUUID();
}

export function clampRange(start: number, end: number, duration: number): { start: number; end: number } | null {
  const left = Math.max(0, Math.min(start, end));
  const right = Math.min(duration, Math.max(start, end));
  if (right - left < MIN_CLIP) return null;
  return { start: left, end: right };
}
