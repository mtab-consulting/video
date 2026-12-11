import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { readBuildStamp } from './build-stamp';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const baseVersion = (JSON.parse(readFileSync(path.join(root, 'extension/manifests/chrome.json'), 'utf8')) as { version: string }).version;
const stamp = readBuildStamp(root, baseVersion);

const entries = [
  ['extension/src/background/index.ts', 'background.js'],
  ['extension/src/content/isolated-scanner.ts', 'content-isolated.js'],
  ['extension/src/content/page-main-hooks.ts', 'content-main.js'],
  ['extension/src/ui/popup/popup.ts', 'popup.js'],
  ['extension/src/ui/options/options.ts', 'options.js'],
  ['extension/src/background/offscreen.ts', 'offscreen.js'],
] as const;

async function bundle(outDir: string, entry: string, fileName: string, emptyOutDir: boolean): Promise<void> {
  await build({
    configFile: false,
    root,
    publicDir: false,
    logLevel: 'warn',
    define: { __UVD_BUILD__: JSON.stringify(stamp) },
    build: {
      outDir,
      emptyOutDir,
      sourcemap: true,
      minify: false,
      target: 'es2022',
      lib: {
        entry: path.join(root, entry),
        formats: ['iife'],
        name: 'UvdBundle',
        fileName: () => fileName,
      },
      rollupOptions: {
        output: {
          extend: true,
          inlineDynamicImports: true,
        },
      },
    },
  });
}

function writeIcon(file: string, size: number): void {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y += 1) {
    const row = y * (size * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < size; x += 1) {
      const index = row + 1 + x * 4;
      const nx = (x + 0.5) / size;
      const ny = (y + 0.5) / size;
      const inside = nx > 0.33 && nx < 0.74 && Math.abs(ny - 0.5) < (nx - 0.28) * 0.72;
      raw[index] = inside ? 255 : 15;
      raw[index + 1] = inside ? 255 : 118;
      raw[index + 2] = inside ? 255 : 110;
      raw[index + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  writeFileSync(file, Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]));
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([length, body, crc]);
}

function crc32(buffer: Buffer): number {
  let crc = ~0;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc;
}

function copyEditor(outDir: string): void {
  const editorDist = path.join(root, 'shorts-editor/dist');
  if (!existsSync(path.join(editorDist, 'index.html'))) return;
  cpSync(editorDist, path.join(outDir, 'editor'), { recursive: true });
}

/**
 * Helper — отдельный процесс, поэтому собирается в ESM, а не в IIFE, и лежит
 * вне пакетов расширения: магазины не должны видеть исполнитель yt-dlp.
 */
async function buildHelper(outDir: string): Promise<void> {
  mkdirSync(outDir, { recursive: true });
  await build({
    configFile: false,
    root,
    publicDir: false,
    logLevel: 'warn',
    build: {
      outDir,
      emptyOutDir: false,
      sourcemap: false,
      minify: false,
      target: 'node20',
      ssr: true,
      lib: {
        entry: path.join(root, 'helper/main.ts'),
        formats: ['es'],
        fileName: () => 'uvd-companion.mjs',
      },
      rollupOptions: {
        external: [/^node:/],
        output: { inlineDynamicImports: true },
      },
    },
  });
  // Vite в ssr-режиме называет файл по entry. Переименовываем в стабильное имя.
  renameSync(path.join(outDir, 'main.js'), path.join(outDir, 'uvd-companion.mjs'));
}

function copyStatic(outDir: string, manifest: string): void {
  mkdirSync(path.join(outDir, 'icons'), { recursive: true });
  for (const size of [16, 32, 48, 128]) writeIcon(path.join(outDir, 'icons', `icon${size}.png`), size);
  cpSync(path.join(root, 'extension/src/ui/popup/popup.html'), path.join(outDir, 'popup.html'));
  cpSync(path.join(root, 'extension/src/ui/popup/popup.css'), path.join(outDir, 'popup.css'));
  cpSync(path.join(root, 'extension/src/ui/options/options.html'), path.join(outDir, 'options.html'));
  cpSync(path.join(root, 'extension/src/ui/options/options.css'), path.join(outDir, 'options.css'));
  cpSync(path.join(root, 'extension/src/background/offscreen.html'), path.join(outDir, 'offscreen.html'));
  const source = JSON.parse(readFileSync(path.join(root, 'extension/manifests', manifest), 'utf8')) as Record<string, unknown>;
  writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify({ ...source, version: stamp.version }, null, 2)}\n`);
}

const chromeDir = path.join(root, 'dist/chrome');
const firefoxDir = path.join(root, 'dist/firefox');
const helperDir = path.join(root, 'dist/helper');
rmSync(chromeDir, { recursive: true, force: true });
rmSync(firefoxDir, { recursive: true, force: true });
rmSync(helperDir, { recursive: true, force: true });
mkdirSync(chromeDir, { recursive: true });

for (const [index, [entry, fileName]] of entries.entries()) {
  await bundle(chromeDir, entry, fileName, index === 0);
}
copyStatic(chromeDir, 'chrome.json');
copyEditor(chromeDir);
cpSync(chromeDir, firefoxDir, { recursive: true });
copyStatic(firefoxDir, 'firefox.json');
await buildHelper(helperDir);
console.log('Сборки готовы: dist/chrome, dist/firefox и dist/helper');
console.log(`Отпечаток: версия ${stamp.version}, commit ${stamp.commit}, собрано ${stamp.builtAt}`);
