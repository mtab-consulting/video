/**
 * Адаптивная конкурентность и упорядоченный буфер.
 *
 * Идея взята из практики aria2 и yt-dlp: соединений не «сколько влезет», а
 * столько, сколько сеть держит прямо сейчас. Растём медленно (после серии
 * удачных ответов), падаем быстро (одна ошибка или таймаут делит окно вдвое).
 * Верхняя граница всегда задана пользователем или настройкой по умолчанию.
 */

export type ConcurrencyBounds = { min: number; max: number; start?: number };

export function clampConcurrency(value: number, bounds: { min: number; max: number }): number {
  if (!Number.isFinite(value)) return bounds.min;
  const rounded = Math.round(value);
  return Math.max(bounds.min, Math.min(bounds.max, rounded));
}

export type LimitStep = { limit: number; streak: number };

/**
 * Шаг адаптации. Успех копит серию; после `limit * 2` успехов подряд окно
 * растёт на единицу. Ошибка сразу сбрасывает серию и делит окно пополам.
 */
export function nextLimit(
  state: LimitStep,
  outcome: 'ok' | 'error',
  bounds: { min: number; max: number },
): LimitStep {
  if (outcome === 'error') {
    return { limit: clampConcurrency(Math.floor(state.limit / 2), bounds), streak: 0 };
  }
  const streak = state.streak + 1;
  if (state.limit >= bounds.max) return { limit: bounds.max, streak };
  if (streak >= state.limit * 2) return { limit: clampConcurrency(state.limit + 1, bounds), streak: 0 };
  return { limit: state.limit, streak };
}

export class AdaptiveLimiter {
  private state: LimitStep;
  private inFlight = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly bounds: ConcurrencyBounds) {
    const start = bounds.start ?? bounds.min;
    this.state = { limit: clampConcurrency(start, bounds), streak: 0 };
  }

  get limit(): number {
    return this.state.limit;
  }

  get active(): number {
    return this.inFlight;
  }

  note(outcome: 'ok' | 'error'): void {
    const before = this.state.limit;
    this.state = nextLimit(this.state, outcome, this.bounds);
    if (this.state.limit > before) this.pump();
  }

  async run<T>(job: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await job();
    } finally {
      this.release();
    }
  }

  private acquire(): Promise<void> {
    if (this.inFlight < this.state.limit) {
      this.inFlight += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => this.queue.push(resolve));
  }

  private release(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    this.pump();
  }

  private pump(): void {
    while (this.queue.length > 0 && this.inFlight < this.state.limit) {
      const next = this.queue.shift();
      if (!next) return;
      this.inFlight += 1;
      next();
    }
  }
}
