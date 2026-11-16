import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const mediaDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'media');
mkdirSync(mediaDir, { recursive: true });

function run(args: string[]): void {
  const result = spawnSync('ffmpeg', ['-y', ...args], { stdio: 'inherit' });
  if (result.status !== 0) throw new Error(`ffmpeg завершился с кодом ${result.status}`);
}

const mp4 = path.join(mediaDir, 'sample.mp4');
const webm = path.join(mediaDir, 'sample.webm');

run([
  '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=24:duration=2',
  '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=2',
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', '-movflags', '+faststart',
  mp4,
]);

try {
  run([
    '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=24:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000:duration=2',
    '-c:v', 'libvpx', '-b:v', '300k', '-c:a', 'libvorbis', '-shortest',
    webm,
  ]);
} catch {
  run([
    '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=24:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000:duration=2',
    '-c:v', 'libvpx', '-b:v', '300k', '-c:a', 'libopus', '-shortest',
    webm,
  ]);
}

run([
  '-i', mp4,
  '-c', 'copy',
  '-f', 'hls',
  '-hls_time', '1',
  '-hls_playlist_type', 'vod',
  '-hls_segment_filename', path.join(mediaDir, 'hls-vod-seg-%d.ts'),
  path.join(mediaDir, 'hls-vod.m3u8'),
]);

run([
  '-i', mp4,
  '-c', 'copy',
  '-f', 'hls',
  '-hls_time', '1',
  '-hls_playlist_type', 'vod',
  '-hls_segment_type', 'fmp4',
  '-hls_fmp4_init_filename', 'hls-fmp4-init.mp4',
  '-hls_segment_filename', path.join(mediaDir, 'hls-fmp4-seg-%d.m4s'),
  path.join(mediaDir, 'hls-fmp4.m3u8'),
]);

const signed = readFileSync(path.join(mediaDir, 'hls-vod.m3u8'), 'utf8')
  .split(/\r?\n/)
  .map((line) => (line && !line.startsWith('#') ? `${line}?token=keepme` : line))
  .join('\n');
writeFileSync(path.join(mediaDir, 'hls-signed.m3u8'), signed);

console.log('Тестовые ролики записаны в fixtures/media');
