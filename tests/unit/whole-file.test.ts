import { describe, expect, it } from 'vitest';
import { isShortFile, readWholeFile, WholeFileError } from '../../extension/src/background/whole-file';

describe('целый файл', () => {
  it('считает коротким кусок, который заметно меньше ролика', () => {
    expect(isShortFile(8 * 1024 * 1024, 80 * 1024 * 1024)).toBe(true);
    expect(isShortFile(80 * 1024 * 1024, 80 * 1024 * 1024)).toBe(false);
    expect(isShortFile(0, 80 * 1024 * 1024)).toBe(true);
  });

  it('дочитывает файл, если первый ответ содержит только начало', async () => {
    const calls: string[] = [];
    const head = new Uint8Array(100).fill(1);
    const tail = new Uint8Array(20_000 - 100).fill(2);
    const fetchImpl: typeof fetch = async (_input, init) => {
      const range = new Headers(init?.headers).get('range');
      calls.push(range ?? '');
      if (!range) {
        return new Response(head, {
          status: 206,
          headers: { 'content-range': 'bytes 0-99/20000', 'content-length': '100' },
        });
      }
      return new Response(tail, {
        status: 206,
        headers: { 'content-range': `bytes 100-${20_000 - 1}/20000`, 'content-length': String(tail.byteLength) },
      });
    };
    const file = await readWholeFile('https://cdn.test/a.mp4', { fetchImpl, expectedBytes: 20_000 });
    expect(file.bytes.byteLength).toBe(20_000);
    expect(file.bytes[0]).toBe(1);
    expect(file.bytes[100]).toBe(2);
    expect(calls[1]).toBe('bytes=100-');
  });

  it('не считает оборванный ответ готовым роликом', async () => {
    const fetchImpl: typeof fetch = async () => new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { 'content-length': '3' },
    });
    await expect(readWholeFile('https://cdn.test/a.mp4', { fetchImpl, expectedBytes: 80_000 })).rejects.toBeInstanceOf(WholeFileError);
  });
});
