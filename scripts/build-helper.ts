import { mkdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

/** Собирает только helper: `npm run build:helper` → dist/helper/uvd-companion.mjs. */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'dist/helper');

rmSync(outDir, { recursive: true, force: true });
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
console.log('Helper готов: dist/helper/uvd-companion.mjs');
