import { AudioSample } from 'mediabunny';
import { clipLength, type Clip } from './model';

const FADE_SECONDS = 0.12;

export function gainAt(clip: Clip, sourceTime: number): number {
  const length = clipLength(clip);
  const into = sourceTime - clip.start;
  const remain = clip.end - sourceTime;
  let envelope = 1;
  if (length > FADE_SECONDS * 2) {
    if (into < FADE_SECONDS) envelope = into / FADE_SECONDS;
    else if (remain < FADE_SECONDS) envelope = Math.max(0, remain / FADE_SECONDS);
  }
  return clip.volume * envelope;
}

export function scaleAudio(sample: AudioSample, gain: number): AudioSample {
  if (gain >= 0.999) return sample;
  const factor = Math.max(0, Math.min(1, gain));
  const buffer = sample.toAudioBuffer();
  for (let channel = 0; channel < buffer.numberOfChannels; channel += 1) {
    const data = buffer.getChannelData(channel);
    for (let index = 0; index < data.length; index += 1) data[index] *= factor;
  }
  return AudioSample.fromAudioBuffer(buffer, sample.timestamp)[0] ?? sample;
}
