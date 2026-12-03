import {
  ALL_FORMATS,
  AudioSampleSink,
  AudioSampleSource,
  BlobSource,
  BufferTarget,
  Input,
  Mp4OutputFormat,
  Output,
  Quality,
  UrlSource,
  VideoSample,
  VideoSampleSink,
  VideoSampleSource,
} from 'mediabunny';
import type { Clip, ShortItem, Sticker } from './model';
import { liveCaptions } from './model';
import { gainAt, scaleAudio } from './audio';
import { paintCaptions, drawCaption } from './overlay';
import { exportLongEdge } from './platform';
import { clampFocus, clampZoom, framePlacement, type PublishFormat } from './publish';

export type MediaOrigin = { file: File } | { url: string };

export type ExportProgress = {
  ratio: number;
  label: string;
};

export type ExportResult = {
  blob: Blob;
  notice?: string;
};

type AudioEncodeChoice = {
  sampleRate: number;
  numberOfChannels: number;
  bitrate: number;
};

const AUDIO_CANDIDATES: AudioEncodeChoice[] = [
  { sampleRate: 48_000, numberOfChannels: 2, bitrate: 128_000 },
  { sampleRate: 48_000, numberOfChannels: 2, bitrate: 96_000 },
  { sampleRate: 48_000, numberOfChannels: 2, bitrate: 64_000 },
  { sampleRate: 48_000, numberOfChannels: 1, bitrate: 96_000 },
  { sampleRate: 44_100, numberOfChannels: 2, bitrate: 128_000 },
  { sampleRate: 44_100, numberOfChannels: 1, bitrate: 96_000 },
  { sampleRate: 32_000, numberOfChannels: 1, bitrate: 64_000 },
];

type TimedSample = {
  timestamp: number;
  duration: number;
  setTimestamp(timestamp: number): void;
  setDuration?(duration: number): void;
  close(): void;
};

function placeSample(sample: TimedSample, clipStart: number, clipEnd: number, offset: number): boolean {
  const visibleStart = Math.max(sample.timestamp, clipStart);
  const visibleEnd = Math.min(sample.timestamp + sample.duration, clipEnd);
  if (visibleEnd - visibleStart < 0.001) return false;
  sample.setTimestamp(offset + (visibleStart - clipStart));
  sample.setDuration?.(visibleEnd - visibleStart);
  return true;
}

export async function exportShort(
  media: MediaOrigin,
  item: ShortItem,
  format: PublishFormat,
  onProgress: (progress: ExportProgress) => void,
  signal: AbortSignal,
): Promise<ExportResult> {
  const clips = item.clips;
  if (clips.length === 0) throw new Error('В шортсе нет фрагментов.');
  const input = new Input({
    source: 'file' in media ? new BlobSource(media.file) : new UrlSource(media.url, {
      maxCacheSize: 8 * 1024 * 1024,
      parallelism: 1,
    }),
    formats: ALL_FORMATS,
    formatOptions: { hls: { offsetTimestampsByDateTime: false } },
  });
  try {
    if (typeof VideoEncoder === 'undefined') {
      throw new Error('Сборка видео здесь недоступна. Нужен Safari 16.4 или новее.');
    }
    const videoTrack = await input.getPrimaryVideoTrack();
    if (!videoTrack) throw new Error('В файле нет видеодорожки.');
    const audioTrack = await input.getPrimaryAudioTrack();
    const audioChoice = audioTrack ? await chooseAudioEncode() : null;
    const total = clips.reduce((sum, clip) => sum + Math.max(0, clip.end - clip.start), 0);
    const fitted = format.width > 0
      ? { width: format.width, height: format.height }
      : fitTrack(videoTrack.displayWidth, videoTrack.displayHeight, exportLongEdge());
    const pixels = Math.max(1, fitted.width * fitted.height);
    const bitrate = Math.round(Math.min(format.width > 0 ? 4_000_000 : 5_000_000, Math.max(900_000, pixels * 0.07 * 30)));
    const output = new Output({
      format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
      target: new BufferTarget(),
    });
    const videoSource = new VideoSampleSource({
      codec: 'avc',
      quality: new Quality({ bitrate }),
    });
    output.addVideoTrack(videoSource);
    const audioSource = audioChoice
      ? new AudioSampleSource({
        codec: 'aac',
        quality: new Quality({ bitrate: audioChoice.bitrate }),
        transform: {
          sampleRate: audioChoice.sampleRate,
          numberOfChannels: audioChoice.numberOfChannels,
        },
      })
      : null;
    if (audioSource) output.addAudioTrack(audioSource);
    await output.start();

    const videoSink = new VideoSampleSink(videoTrack);
    const audioSink = audioTrack ? new AudioSampleSink(audioTrack) : null;
    const captions = liveCaptions(item);
    const sticker = await loadSticker(item.sticker);
    let offset = 0;
    let done = 0;
    for (const [index, clip] of clips.entries()) {
      throwIfAborted(signal);
      onProgress({ ratio: total > 0 ? done / total : 0, label: `Фрагмент ${index + 1} из ${clips.length}` });
      await writeVideo(videoSink, videoSource, clip, offset, captions, sticker, format, signal);
      if (audioSink && audioSource) await writeAudio(audioSink, audioSource, clip, offset, signal);
      const length = Math.max(0, clip.end - clip.start);
      offset += length;
      done += length;
      onProgress({ ratio: total > 0 ? done / total : 1, label: `Фрагмент ${index + 1} из ${clips.length}` });
    }
    await output.finalize();
    const buffer = output.target.buffer;
    if (!buffer) throw new Error('Не удалось собрать файл.');
    return {
      blob: new Blob([buffer], { type: 'video/mp4' }),
      notice: audioTrack && !audioChoice ? 'Звук этим браузером не записывается, файл собран без звука.' : undefined,
    };
  } finally {
    input.dispose();
  }
}

async function writeVideo(
  sink: VideoSampleSink,
  source: VideoSampleSource,
  clip: Clip,
  offset: number,
  captions: ShortItem['captions'],
  sticker: HTMLImageElement | null,
  format: PublishFormat,
  signal: AbortSignal,
): Promise<void> {
  let first = true;
  for await (const sample of sink.samples(clip.start, clip.end)) {
    throwIfAborted(signal);
    await consume(sample, clip, offset, async (current) => {
      const prepared = await frameForPublish(current, clip, captions, sticker, current.timestamp + current.duration / 2, format);
      try {
        await source.add(prepared.frame, first ? { keyFrame: true } : undefined);
      } finally {
        for (const extra of prepared.extra) extra.close();
      }
      first = false;
    });
  }
}

async function frameForPublish(
  sample: VideoSample,
  clip: Clip,
  captions: ShortItem['captions'],
  sticker: HTMLImageElement | null,
  localTime: number,
  format: PublishFormat,
): Promise<{ frame: VideoSample; extra: VideoSample[] }> {
  const fitted = format.width > 0
    ? { width: format.width, height: format.height }
    : fitTrack(sample.displayWidth, sample.displayHeight, exportLongEdge());
  const custom = format.width > 0
    || sticker != null
    || clampZoom(clip.zoom) !== 1
    || clampFocus(clip.focusX) !== 0.5
    || clampFocus(clip.focusY) !== 0.5;
  if (!custom) {
    const painted = paintCaptions(sample, captions, localTime, exportLongEdge());
    return { frame: painted, extra: painted === sample ? [] : [painted] };
  }
  const canvas = canvasOf(fitted.width, fitted.height);
  const context = canvas.getContext('2d');
  if (!context) return { frame: sample, extra: [] };
  context.fillStyle = '#000';
  context.fillRect(0, 0, canvas.width, canvas.height);
  const place = framePlacement(
    sample.displayWidth,
    sample.displayHeight,
    canvas.width,
    canvas.height,
    clampFocus(clip.focusX),
    clampFocus(clip.focusY),
    clampZoom(clip.zoom),
  );
  sample.draw(context, place.x, place.y, place.width, place.height);
  if (sticker) drawSticker(context, sticker, canvas.width, canvas.height);
  for (const caption of captions) {
    if (localTime < caption.start || localTime >= caption.end || !caption.text.trim()) continue;
    drawCaption(context, caption, canvas.width, canvas.height);
  }
  const frame = new VideoSample(canvas, { timestamp: sample.timestamp, duration: sample.duration });
  return { frame, extra: [frame] };
}

function drawSticker(context: CanvasRenderingContext2D, image: HTMLImageElement, frameWidth: number, frameHeight: number): void {
  const sticker = currentSticker;
  if (!sticker) return;
  const width = frameWidth * sticker.scale;
  const height = width * sticker.aspect;
  context.drawImage(image, frameWidth * sticker.x - width / 2, frameHeight * sticker.y - height / 2, width, height);
}

let currentSticker: Sticker | undefined;

async function loadSticker(sticker: Sticker | undefined): Promise<HTMLImageElement | null> {
  currentSticker = sticker;
  if (!sticker?.href.startsWith('data:image/png')) return null;
  const image = new Image();
  image.src = sticker.href;
  await image.decode();
  return image;
}

const frameCanvases = new Map<string, HTMLCanvasElement>();

function canvasOf(width: number, height: number): HTMLCanvasElement {
  const key = `${width}x${height}`;
  let canvas = frameCanvases.get(key);
  if (!canvas) {
    canvas = document.createElement('canvas');
    frameCanvases.set(key, canvas);
  }
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  return canvas;
}

async function writeAudio(
  sink: AudioSampleSink,
  source: AudioSampleSource,
  clip: Clip,
  offset: number,
  signal: AbortSignal,
): Promise<void> {
  for await (const sample of sink.samples(clip.start, clip.end)) {
    throwIfAborted(signal);
    await consume(sample, clip, offset, async (current) => {
      const at = clip.start + Math.max(0, current.timestamp - offset);
      const gained = scaleAudio(current, gainAt(clip, at));
      try {
        await source.add(gained);
      } finally {
        if (gained !== current) gained.close();
      }
    });
  }
}

async function consume<T extends TimedSample>(
  sample: T,
  clip: Clip,
  offset: number,
  write: (sample: T) => Promise<void>,
): Promise<void> {
  try {
    if (!placeSample(sample, clip.start, clip.end, offset)) return;
    await write(sample);
  } finally {
    sample.close();
  }
}

function fitTrack(width: number, height: number, maxLong: number): { width: number; height: number } {
  const long = Math.max(width, height);
  const scale = long > maxLong ? maxLong / long : 1;
  return {
    width: Math.max(2, Math.round((width * scale) / 2) * 2),
    height: Math.max(2, Math.round((height * scale) / 2) * 2),
  };
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException('Сборка отменена.', 'AbortError');
}

async function chooseAudioEncode(): Promise<AudioEncodeChoice | null> {
  if (typeof AudioEncoder === 'undefined') return null;
  for (const candidate of AUDIO_CANDIDATES) {
    try {
      const support = await AudioEncoder.isConfigSupported({
        codec: 'mp4a.40.2',
        sampleRate: candidate.sampleRate,
        numberOfChannels: candidate.numberOfChannels,
        bitrate: candidate.bitrate,
      });
      if (support.supported) return candidate;
    } catch {
      // Браузер отклонил сам запрос проверки.
    }
  }
  return null;
}
