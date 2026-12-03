import { clampCaptionY, clampVolume, newId, type ShortItem, type Sticker } from './model';
import { clampFocus, clampZoom } from './publish';

type StoredClip = { start: number; end: number; volume?: number; focusX?: number; focusY?: number; zoom?: number };
type StoredCaption = {
  text: string;
  start: number;
  end: number;
  y?: number;
  place?: 'top' | 'middle' | 'bottom';
  span?: 'all' | 'timed';
};
type StoredShort = { title: string; clips: StoredClip[]; captions?: StoredCaption[]; sticker?: Sticker };
type StoredProject = { shorts: StoredShort[] };

export function readProject(source: File): ShortItem[] | null {
  const raw = localStorage.getItem(projectKey(source));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as StoredProject;
    if (!Array.isArray(parsed.shorts)) return null;
    return parsed.shorts.map((item, index) => ({
      id: newId(),
      title: item.title || `Шорт ${index + 1}`,
      clips: (item.clips ?? []).map((clip) => ({
        id: newId(),
        start: clip.start,
        end: clip.end,
        volume: clampVolume(clip.volume),
        focusX: clampFocus(clip.focusX),
        focusY: clampFocus(clip.focusY),
        zoom: clampZoom(clip.zoom),
      })),
      captions: (item.captions ?? []).map((caption) => ({
        id: newId(),
        text: caption.text ?? '',
        start: caption.start,
        end: caption.end,
        y: clampCaptionY(caption.y ?? yFromPlace(caption.place)),
        span: caption.span === 'timed' ? undefined : 'all' as const,
      })),
      sticker: validSticker(item.sticker),
    }));
  } catch {
    return null;
  }
}

export function writeProject(source: File, shorts: ShortItem[]): void {
  const payload: StoredProject = {
    shorts: shorts.map((item) => ({
      title: item.title,
      clips: item.clips.map((clip) => ({
        start: clip.start,
        end: clip.end,
        volume: clip.volume,
        focusX: clampFocus(clip.focusX),
        focusY: clampFocus(clip.focusY),
        zoom: clampZoom(clip.zoom),
      })),
      captions: item.captions.map((caption) => ({
        text: caption.text,
        start: caption.start,
        end: caption.end,
        y: caption.y,
        span: caption.span === 'all' ? 'all' as const : 'timed' as const,
      })),
      sticker: item.sticker,
    })),
  };
  localStorage.setItem(projectKey(source), JSON.stringify(payload));
}

function yFromPlace(place: StoredCaption['place']): number {
  if (place === 'top') return 0.16;
  if (place === 'middle') return 0.5;
  return 0.82;
}

function validSticker(sticker: Sticker | undefined): Sticker | undefined {
  if (!sticker || !sticker.href.startsWith('data:image/png')) return undefined;
  return {
    href: sticker.href,
    x: clampFocus(sticker.x),
    y: clampFocus(sticker.y),
    scale: Math.max(0.05, Math.min(1, sticker.scale)),
    aspect: sticker.aspect > 0 ? sticker.aspect : 1,
  };
}

function projectKey(source: File): string {
  return `shorts-editor:${source.name}:${source.size}:${source.lastModified}`;
}
