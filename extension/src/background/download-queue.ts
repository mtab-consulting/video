/**
 * Очередь задач загрузки.
 *
 * Зачем: одновременно качающихся файлов не должно быть «сколько нажали».
 * Каждый файл уже внутри себя открывает несколько соединений, поэтому три
 * параллельных файла по восемь соединений — это 24 запроса к одному CDN;
 * часть серверов начинает резать скорость или отвечать 429. Очередь держит
 * общий предел файлов, а остальные запускает по мере завершения.
 *
 * Отмена задачи, которая ещё стоит в очереди, не запускает её вовсе.
 */
export type QueueJob<T> = {
  key: string;
  run: () => Promise<T>;
  /** Вызывается, если задачу сняли до запуска. */
  onDropped?: () => void;
  /** Вызывается, когда задача действительно вышла из очереди и начала работу. */
  onStart?: () => void;
};

type Entry = {
  key: string;
  run: () => Promise<unknown>;
  onDropped?: () => void;
  onStart?: () => void;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
};

export class DownloadQueue {
  private readonly pending: Entry[] = [];
  private readonly running = new Map<string, Entry>();

  constructor(private limit: number) {
    this.limit = Math.max(1, Math.round(limit));
  }

  get active(): number {
    return this.running.size;
  }

  get waiting(): number {
    return this.pending.length;
  }

  /** Есть ли свободное место прямо сейчас: задача запустится без ожидания. */
  get canStartNow(): boolean {
    return this.running.size < this.limit;
  }

  setLimit(limit: number): void {
    this.limit = Math.max(1, Math.round(limit));
    this.pump();
  }

  run<T>(job: QueueJob<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.pending.push({
        key: job.key,
        run: job.run as () => Promise<unknown>,
        onDropped: job.onDropped,
        onStart: job.onStart,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      this.pump();
    });
  }

  /** Снимает с очереди конкретную задачу; работающую не трогает. */
  cancel(key: string): boolean {
    const index = this.pending.findIndex((entry) => entry.key === key);
    if (index < 0) return false;
    const [entry] = this.pending.splice(index, 1);
    if (!entry) return false;
    entry.onDropped?.();
    entry.reject(new QueueDropped());
    return true;
  }

  isWaiting(key: string): boolean {
    return this.pending.some((entry) => entry.key === key);
  }

  private pump(): void {
    while (this.running.size < this.limit && this.pending.length > 0) {
      const entry = this.pending.shift();
      if (!entry) return;
      this.running.set(entry.key, entry);
      // Задача вышла из очереди: до этого момента карточка должна показывать
      // очередь, после — уже реальную стадию загрузки.
      entry.onStart?.();
      void Promise.resolve()
        .then(entry.run)
        .then(entry.resolve, entry.reject)
        .finally(() => {
          this.running.delete(entry.key);
          this.pump();
        });
    }
  }
}

export class QueueDropped extends Error {
  constructor() {
    super('Задача снята с очереди до запуска.');
    this.name = 'QueueDropped';
  }
}
