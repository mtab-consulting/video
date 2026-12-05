import type { HlsSegment } from './hls-playlist';

/**
 * Состояние живой записи HLS: что уже скачано, сколько это длится,
 * где окно успело сдвинуться и где сменилась непрерывность.
 *
 * Чистая логика без сети: её проверяют юнит-тесты, а `hls-assemble.ts`
 * применяет её в цикле догрузки.
 */

export type WindowNote = {
  /** Окно сдвинулось так, что сегменты между прошлым и текущим уже не отдать. */
  gap: boolean;
  /** Первый сегмент после сдвига — уже не тот, что был последним скачанным. */
  rotated: boolean;
};

export type LiveSnapshot = {
  seen: number;
  gaps: number;
  discontinuities: number;
  durationSec: number;
  lastSequence?: number;
};

export function segmentKey(segment: HlsSegment): string {
  return `${segment.sequence}\u001f${segment.url}\u001f${segment.byteRange?.start ?? ''}\u001f${segment.byteRange?.length ?? ''}`;
}

/**
 * Новые сегменты окна: те, что ещё не скачаны, по возрастанию номера.
 * Плейлист может повторно отдать уже скачанные сегменты — их отсекаем
 * по ключу (номер + адрес + byte range). Это и есть дедупликация.
 */
export function freshSegments(segments: HlsSegment[], seen: ReadonlySet<string>): HlsSegment[] {
  const unique = new Map<string, HlsSegment>();
  for (const segment of segments) {
    const key = segmentKey(segment);
    if (seen.has(key) || unique.has(key)) continue;
    unique.set(key, segment);
  }
  return [...unique.values()].sort((left, right) => left.sequence - right.sequence);
}

/**
 * Хранитель состояния записи. Один экземпляр на запись.
 * `note()` вызывается после успешной записи сегментов в файл.
 */
export class LiveWindowTracker {
  private readonly seen = new Set<string>();
  private gaps = 0;
  private discontinuities = 0;
  private duration = 0;
  private lastSequence: number | undefined;
  private lastExpected: number | undefined;
  private discontinuitySequence: number | undefined;

  pending(segments: HlsSegment[]): HlsSegment[] {
    return freshSegments(segments, this.seen);
  }

  /**
   * Отмечает пачку как записанную. Возвращает, был ли разрыв.
   * Смена EXT-X-DISCONTINUITY-SEQUENCE между опросами тоже считается разрывом:
   * метки времени в файле могут скакнуть.
   */
  mark(segments: HlsSegment[], discontinuitySequence?: number): WindowNote {
    let gap = false;
    let rotated = false;
    let discontinuities = 0;
    for (const segment of segments) {
      if (segment.discontinuity) discontinuities += 1;
      if (this.lastExpected != null && segment.sequence > this.lastExpected) {
        gap = true;
        rotated = true;
      }
      if (this.lastExpected != null && segment.sequence < this.lastExpected) rotated = true;
      this.seen.add(segmentKey(segment));
      this.duration += segment.duration > 0 ? segment.duration : 0;
      this.lastSequence = segment.sequence;
      this.lastExpected = segment.sequence + 1;
    }
    if (segments.length === 0) return { gap: false, rotated: false };
    if (this.discontinuitySequence != null && discontinuitySequence != null && discontinuitySequence > this.discontinuitySequence) {
      this.discontinuities += discontinuitySequence - this.discontinuitySequence;
      gap = true;
    }
    if (discontinuitySequence != null) this.discontinuitySequence = discontinuitySequence;
    this.discontinuities += discontinuities;
    if (gap) this.gaps += 1;
    return { gap, rotated };
  }

  /** Окно сдвинулось и часть сегментов уже недоступна — фиксируем пропуск без скачивания. */
  noteShift(playlistSequence: number | undefined, expectedSequence: number | undefined): boolean {
    if (playlistSequence == null || expectedSequence == null) return false;
    if (playlistSequence <= expectedSequence) return false;
    this.gaps += 1;
    return true;
  }

  get size(): number {
    return this.seen.size;
  }

  snapshot(): LiveSnapshot {
    return {
      seen: this.seen.size,
      gaps: this.gaps,
      discontinuities: this.discontinuities,
      durationSec: Math.round(this.duration * 1000) / 1000,
      lastSequence: this.lastSequence,
    };
  }

  has(key: string): boolean {
    return this.seen.has(key);
  }
}

/** Интервал опроса плейлиста: половина target duration, но не чаще раза в секунду. */
export function pollIntervalMs(targetDurationSec: number | undefined): number {
  const target = targetDurationSec && targetDurationSec > 0 ? targetDurationSec : 2;
  return Math.max(1000, Math.round(target * 500));
}

export function liveNotice(snapshot: LiveSnapshot): string {
  const parts = ['Сохранено с момента записи, не с начала эфира.'];
  if (snapshot.gaps > 0) parts.push('В записи есть пропуск: окно успело сдвинуться, и часть сегментов уже исчезла.');
  if (snapshot.discontinuities > 0) parts.push('В потоке была смена непрерывности (EXT-X-DISCONTINUITY): на стыке возможен скачок изображения или звука.');
  return parts.join(' ');
}
