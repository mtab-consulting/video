import { VideoSample } from 'mediabunny';
import { captionsAt, type Caption } from './model';

let frame: HTMLCanvasElement | null = null;

export function paintCaptions(
  sample: VideoSample,
  captions: Caption[],
  localTime: number,
  maxLong = Number.POSITIVE_INFINITY,
): VideoSample {
  const visible = captionsAt(captions, localTime);
  const fitted = fitSize(sample.displayWidth, sample.displayHeight, maxLong);
  const sameSize = fitted.width === sample.displayWidth && fitted.height === sample.displayHeight;
  if (visible.length === 0 && sameSize) return sample;
  if (fitted.width < 2 || fitted.height < 2) return sample;
  const canvas = canvasOf(fitted.width, fitted.height);
  const context = canvas.getContext('2d');
  if (!context) return sample;
  context.clearRect(0, 0, fitted.width, fitted.height);
  sample.draw(context, 0, 0, fitted.width, fitted.height);
  for (const caption of visible) drawCaption(context, caption, fitted.width, fitted.height);
  return new VideoSample(canvas, { timestamp: sample.timestamp, duration: sample.duration });
}

function fitSize(width: number, height: number, maxLong: number): { width: number; height: number } {
  const long = Math.max(width, height);
  const scale = long > maxLong ? maxLong / long : 1;
  return {
    width: even(width * scale),
    height: even(height * scale),
  };
}

function even(value: number): number {
  return Math.max(2, Math.round(value / 2) * 2);
}

export function drawCaption(
  context: CanvasRenderingContext2D,
  caption: Caption,
  width: number,
  height: number,
): void {
  const size = Math.max(18, Math.round(height * 0.055));
  context.font = `700 ${size}px "Segoe UI", system-ui, sans-serif`;
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.lineJoin = 'round';
  context.lineWidth = Math.max(4, size * 0.14);
  context.strokeStyle = 'rgba(0, 0, 0, 0.78)';
  context.fillStyle = '#ffffff';
  const lines = wrap(context, caption.text.trim(), width * 0.86);
  const lineHeight = size * 1.25;
  const block = lines.length * lineHeight;
  const y = anchor(caption.y, height, block);
  lines.forEach((line, index) => {
    const lineY = y + index * lineHeight;
    context.strokeText(line, width / 2, lineY);
    context.fillText(line, width / 2, lineY);
  });
}

function anchor(y: number, height: number, block: number): number {
  const clamped = Math.max(0, Math.min(1, y));
  const pad = block / 2 + height * 0.04;
  const span = Math.max(1, height - pad * 2);
  return pad + span * clamped;
}

function wrap(context: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (context.measureText(next).width > maxWidth && line) {
      lines.push(line);
      line = word;
    } else {
      line = next;
    }
  }
  if (line) lines.push(line);
  return lines.length > 0 ? lines : [''];
}

function canvasOf(width: number, height: number): HTMLCanvasElement {
  if (!frame) frame = document.createElement('canvas');
  if (frame.width !== width || frame.height !== height) {
    frame.width = width;
    frame.height = height;
  }
  return frame;
}
