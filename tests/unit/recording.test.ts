import { describe, expect, it } from 'vitest';
import {
  RECORDING_LIMITS,
  activeMsOf,
  bytesText,
  clockText,
  createActiveClock,
  createTape,
  describeTape,
  extensionForMime,
  failureFromDomError,
  limitStatus,
  pauseTape,
  recordingFailure,
  resumeTape,
  restrictUrlReason,
  shortMime,
  stopReason,
} from '../../extension/src/common/recording';
import { activeTapeForTab, patchTape, removeTape, summarizeTapes, trimTapes, upsertTape } from '../../extension/src/common/tapes';

const base = { id: 'tape-1', mode: 'tab' as const, tabId: 7 };

describe('модель записи', () => {
  it('не считает паузу в активную длительность', () => {
    const tape = createTape({ ...base, now: 1_000 });
    const running = { ...tape, phase: 'recording' as const, startedAt: 1_000 };
    expect(activeMsOf(running, 61_000)).toBe(60_000);
    const paused = pauseTape(running, 61_000);
    expect(paused.phase).toBe('paused');
    // Время на паузе не идёт.
    expect(activeMsOf(paused, 120_000)).toBe(60_000);
    const resumed = resumeTape(paused, 120_000);
    expect(activeMsOf(resumed, 150_000)).toBe(90_000);
  });

  it('предупреждает до предела и останавливает на пределе длительности', () => {
    const tape = createTape({ ...base, now: 0 });
    const running = { ...tape, phase: 'recording' as const, startedAt: 0 };
    const max = RECORDING_LIMITS.tabMaxSeconds;
    const almost = { ...running, activeMs: (max - 60) * 1000, startedAt: Date.now() };
    expect(limitStatus(almost).level).toBe('warning');
    const over = { ...running, activeMs: max * 1000, startedAt: Date.now() };
    expect(limitStatus(over).level).toBe('exceeded');
    expect(stopReason(over)?.code).toBe('too-long');
  });

  it('ловит предел размера и подбирает причину остановки', () => {
    const tape = createTape({ ...base, now: 0 });
    const big = { ...tape, phase: 'recording' as const, startedAt: Date.now(), bytes: RECORDING_LIMITS.tabMaxBytes + 1 };
    expect(limitStatus(big)).toMatchObject({ level: 'exceeded', kind: 'size' });
    expect(stopReason(big)?.code).toBe('too-large');
    // HLS пишет на диск, поэтому его предел размера выше.
    const hls = { ...big, mode: 'hls' as const };
    expect(limitStatus(hls).level).toBe('ok');
  });

  it('форматирует время и размер', () => {
    expect(clockText(0)).toBe('00:00');
    expect(clockText(65_000)).toBe('01:05');
    expect(clockText(3_725_000)).toBe('1:02:05');
    expect(bytesText(2048)).toBe('2,0 КБ');
    expect(bytesText(1536 * 1024)).toBe('1,5 МБ');
  });

  it('описывает запись с таймером, размером и тем, что будет сохранено', () => {
    const tape = createTape({ ...base, tabTitle: 'Эфир', now: 0 });
    const running = { ...tape, phase: 'recording' as const, startedAt: 0, bytes: 5 * 1024 * 1024, mimeType: 'video/webm;codecs=vp9,opus' };
    const view = describeTape(running, 65_000);
    expect(view.title).toContain('01:05');
    expect(view.title).toContain('5 МБ');
    expect(view.detail).toContain('Эфир');
    expect(view.detail).toContain('WebM');
    expect(view.canPause).toBe(true);
    expect(view.canStop).toBe(true);
  });

  it('не даёт «тихой» записи: сводка для значка перечисляет потоки', () => {
    const first = { ...createTape({ ...base, now: 0 }), phase: 'recording' as const };
    const second = { ...createTape({ ...base, id: 'tape-2', tabId: 8, now: 0 }), phase: 'paused' as const };
    expect(summarizeTapes([])).toBeNull();
    const summary = summarizeTapes([first, second]);
    expect(summary?.active).toBe(2);
    expect(summary?.paused).toBe(1);
    expect(summary?.title).toContain('2 потоков');
  });

  it('переводит отказы браузера в понятные причины', () => {
    expect(failureFromDomError(new DOMException('denied', 'NotAllowedError')).code).toBe('denied');
    expect(failureFromDomError(new Error('Extension has not been invoked for the current page')).code).toBe('not-invoked');
    expect(failureFromDomError(new DOMException('bad', 'InvalidStateError')).code).toBe('restricted-url');
    expect(failureFromDomError(new DOMException('quota', 'QuotaExceededError')).code).toBe('too-large');
    expect(failureFromDomError(new Error('Cannot capture a chrome:// page')).code).toBe('restricted-url');
  });

  it('запрещает захват служебных страниц, но не обычных', () => {
    expect(restrictUrlReason('https://site.test/video')).toBeNull();
    expect(restrictUrlReason('chrome://extensions')?.code).toBe('restricted-url');
    expect(restrictUrlReason('chrome-extension://abc/popup.html')?.code).toBe('restricted-url');
    expect(restrictUrlReason('about:blank')?.code).toBe('restricted-url');
  });

  it('сохраняет у ошибки конкретную причину и действие', () => {
    const failure = recordingFailure('auth');
    expect(failure.message).toContain('401/403');
    expect(failure.action).toContain('cookie');
    expect(extensionForMime('video/mp4')).toBe('mp4');
    expect(extensionForMime('video/webm;codecs=vp9')).toBe('webm');
    expect(shortMime('video/mp2t')).toBe('MPEG-TS');
  });

  it('счётчик активного времени не съедает паузу', () => {
    const clock = createActiveClock(0);
    clock.pause(10_000);
    clock.resume(30_000);
    expect(clock.activeMs(50_000)).toBe(30_000);
    expect(clock.paused()).toBe(false);
  });
});

describe('список записей', () => {
  it('обновляет запись по id и не плодит дубликаты', () => {
    const first = createTape({ ...base, now: 0 });
    let list = upsertTape([], first);
    list = upsertTape(list, { ...first, bytes: 10 });
    expect(list).toHaveLength(1);
    expect(list[0]?.bytes).toBe(10);
    list = patchTape(list, first.id, { phase: 'paused' });
    expect(list[0]?.phase).toBe('paused');
    expect(removeTape(list, first.id)).toHaveLength(0);
  });

  it('находит активную запись вкладки', () => {
    const running = { ...createTape({ ...base, now: 0 }), phase: 'recording' as const };
    const done = { ...createTape({ ...base, id: 'old', now: 0 }), phase: 'saved' as const };
    const list = [done, running];
    expect(activeTapeForTab(list, 7)?.id).toBe('tape-1');
    expect(activeTapeForTab(list, 99)).toBeUndefined();
  });

  it('завершённые записи не копятся без предела', () => {
    const done = Array.from({ length: 30 }, (_, index) => ({
      ...createTape({ ...base, id: `done-${index}`, now: 0 }),
      phase: 'saved' as const,
    }));
    const active = { ...createTape({ ...base, id: 'live', now: 0 }), phase: 'recording' as const };
    const trimmed = trimTapes([...done, active]);
    expect(trimmed.some((tape) => tape.id === 'live')).toBe(true);
    expect(trimmed.length).toBeLessThan(done.length + 1);
  });
});
