/**
 * Ошибка скачивания, которую можно показать человеку: сообщение, что сделать и
 * машинный код. Живёт отдельно от `whole-file.ts`, чтобы загрузчик фрагментов
 * и HLS-сборщик не зависели друг от друга циклически.
 */
export type WholeFileErrorCode = 'incomplete' | 'too-large' | 'http' | 'network' | 'aborted';

export class WholeFileError extends Error {
  constructor(
    message: string,
    readonly action: string,
    readonly code: WholeFileErrorCode,
  ) {
    super(message);
    this.name = 'WholeFileError';
  }
}

export function abortedError(): WholeFileError {
  return new WholeFileError(
    'Загрузка отменена.',
    'Нажмите «Скачать» ещё раз, если файл нужен.',
    'aborted',
  );
}
