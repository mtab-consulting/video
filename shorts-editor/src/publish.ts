export type PublishFormat = {
  id: 'original' | 'vertical' | 'feed' | 'square';
  label: string;
  width: number;
  height: number;
};

export const PUBLISH_FORMATS: PublishFormat[] = [
  { id: 'original', label: 'Как есть', width: 0, height: 0 },
  { id: 'vertical', label: 'ТикТок, Reels, Shorts · 9:16', width: 1080, height: 1920 },
  { id: 'feed', label: 'Инстаграм · 4:5', width: 1080, height: 1350 },
  { id: 'square', label: 'Квадрат · 1:1', width: 1080, height: 1080 },
];

export function publishFormat(id: string | undefined): PublishFormat {
  return PUBLISH_FORMATS.find((item) => item.id === id) ?? PUBLISH_FORMATS[0]!;
}

export function publishFileTag(format: PublishFormat): string {
  if (format.id === 'vertical') return '9x16';
  if (format.id === 'feed') return '4x5';
  if (format.id === 'square') return '1x1';
  return '';
}

export type FramePlacement = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export function clampFocus(value: number | undefined): number {
  if (value == null || !Number.isFinite(value)) return 0.5;
  return Math.max(0, Math.min(1, value));
}

export function clampZoom(value: number | undefined): number {
  if (value == null || !Number.isFinite(value)) return 1;
  return Math.max(0.35, Math.min(2.5, value));
}

export function framePlacement(
  sourceWidth: number,
  sourceHeight: number,
  frameWidth: number,
  frameHeight: number,
  focusX: number,
  focusY: number,
  zoom: number,
): FramePlacement {
  const cover = Math.max(frameWidth / sourceWidth, frameHeight / sourceHeight);
  const scale = cover * clampZoom(zoom);
  const width = sourceWidth * scale;
  const height = sourceHeight * scale;
  return {
    width,
    height,
    x: (frameWidth - width) * clampFocus(focusX),
    y: (frameHeight - height) * clampFocus(focusY),
  };
}
