/**
 * Точка входа uvd-companion. Запуск: node dist/helper/uvd-companion.mjs
 * Переменные: UVD_COMPANION_PORT, UVD_COMPANION_TOKEN, UVD_YTDLP, UVD_FFMPEG.
 */

import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { startCompanion, COMPANION_VERSION, DEFAULT_PORT } from './server';
import type { BinaryInfo, YtdlpHandle, YtdlpOutcome, YtdlpRunner } from './types';

const ytdlpBinary = (process.env.UVD_YTDLP || 'yt-dlp').trim() || 'yt-dlp';
const ffmpegBinary = (process.env.UVD_FFMPEG || 'ffmpeg').trim() || 'ffmpeg';

function probeBinary(binary: string, args: string[]): Promise<BinaryInfo> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value: BinaryInfo): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      done({ ok: false, error: error instanceof Error ? error.message : String(error) });
      return;
    }
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (!out) out += chunk.toString('utf8');
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      done({ ok: false, error: error.code === 'ENOENT' ? `${binary} не найден в PATH` : error.message });
    });
    child.on('close', (code) => {
      const line = out.split('\n').map((item) => item.trim()).find(Boolean) ?? '';
      done(code === 0 ? { ok: true, version: line.slice(0, 90), path: binary } : { ok: false, error: `код ${code}: ${line.slice(0, 160)}` });
    });
    setTimeout(() => {
      child.kill('SIGKILL');
      done({ ok: false, error: 'проверка не ответила за 5 секунд' });
    }, 5_000).unref();
  });
}

const runner: YtdlpRunner = {
  spawn(args: string[], onStdoutLine?: (line: string) => void): YtdlpHandle {
    let child: ChildProcessWithoutNullStreams | undefined;
    const done = new Promise<YtdlpOutcome>((resolve) => {
      let stdout = '';
      let stderr = '';
      try {
        child = spawn(ytdlpBinary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (error) {
        resolve({ code: -1, stdout: '', stderr: error instanceof Error ? error.message : String(error) });
        return;
      }
      let lineBuffer = '';
      child.stdout.on('data', (chunk: Buffer) => {
        if (!onStdoutLine) {
          stdout += chunk.toString('utf8');
          if (stdout.length > 16 * 1024 * 1024) stdout = stdout.slice(-8 * 1024 * 1024);
          return;
        }
        lineBuffer += chunk.toString('utf8');
        let index = lineBuffer.indexOf('\n');
        while (index >= 0) {
          onStdoutLine(lineBuffer.slice(0, index));
          lineBuffer = lineBuffer.slice(index + 1);
          index = lineBuffer.indexOf('\n');
        }
        if (lineBuffer.length > 64 * 1024) lineBuffer = lineBuffer.slice(-1024);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
        if (stderr.length > 512 * 1024) stderr = stderr.slice(-256 * 1024);
      });
      child.on('error', (error: NodeJS.ErrnoException) => {
        resolve({ code: -1, stdout, stderr: `${stderr}\nyt-dlp: ${error.code === 'ENOENT' ? 'command not found' : error.message}` });
      });
      child.on('close', (code) => {
        if (lineBuffer && onStdoutLine) onStdoutLine(lineBuffer);
        resolve({ code, stdout, stderr });
      });
    });
    return {
      done,
      cancel: () => {
        child?.kill('SIGTERM');
        setTimeout(() => child?.kill('SIGKILL'), 2_000).unref();
      },
    };
  },
  ytdlp: () => probeBinary(ytdlpBinary, ['--version']),
  ffmpeg: () => probeBinary(ffmpegBinary, ['-version']),
};

function argValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const port = Number(process.env.UVD_COMPANION_PORT || argValue('--port') || DEFAULT_PORT) || DEFAULT_PORT;

void startCompanion({
  runner,
  token: process.env.UVD_COMPANION_TOKEN,
  port,
}).then((app) => {
  console.log(`uvd-companion ${COMPANION_VERSION} слушает http://127.0.0.1:${app.port}`);
  console.log(`yt-dlp: ${ytdlpBinary}, ffmpeg: ${ffmpegBinary}`);
  console.log('Остановить: Ctrl+C.');
  const stop = (): void => {
    void app.close().then(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}).catch((error: unknown) => {
  console.error('uvd-companion не запустился:', error instanceof Error ? error.message : String(error));
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  console.error('uvd-companion: необработанный отказ', reason);
});
