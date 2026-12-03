import { defineConfig } from 'vite';
import { safariExtension } from './safari-pack';

export default defineConfig(({ command }) => ({
  base: command === 'build' ? './' : '/',
  server: { port: 5177, strictPort: true },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  plugins: [safariExtension()],
}));
