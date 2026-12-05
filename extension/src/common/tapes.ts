import { isTapeActive, type TapeState } from './recording';

export const MAX_TAPES = 12;

export type TapeList = TapeState[];

export function upsertTape(list: TapeList, tape: TapeState): TapeList {
  const index = list.findIndex((item) => item.id === tape.id);
  if (index >= 0) {
    const next = [...list];
    next[index] = tape;
    return trimTapes(next);
  }
  return trimTapes([tape, ...list]);
}

export function patchTape(list: TapeList, id: string, patch: Partial<TapeState>): TapeList {
  const index = list.findIndex((item) => item.id === id);
  if (index < 0) return list;
  const next = [...list];
  next[index] = { ...next[index]!, ...patch };
  return trimTapes(next);
}

export function removeTape(list: TapeList, id: string): TapeList {
  return list.filter((item) => item.id !== id);
}

/** Завершённые записи не копятся: держим последние несколько. */
export function trimTapes(list: TapeList): TapeList {
  const active = list.filter(isTapeActive);
  const finished = list.filter((item) => !isTapeActive(item)).slice(0, MAX_TAPES);
  return [...active, ...finished];
}

export function activeTapes(list: TapeList): TapeState[] {
  return list.filter(isTapeActive);
}

export function activeTapeForTab(list: TapeList, tabId: number): TapeState | undefined {
  return list.find((item) => item.tabId === tabId && isTapeActive(item));
}

export type TapeSummary = {
  active: number;
  paused: number;
  bytes: number;
  title: string;
};

/** Сводка для значка на иконке: без неё запись была бы «тихой». */
export function summarizeTapes(list: TapeList): TapeSummary | null {
  const active = activeTapes(list);
  if (active.length === 0) return null;
  const paused = active.filter((item) => item.phase === 'paused').length;
  const bytes = active.reduce((sum, item) => sum + (item.bytes || 0), 0);
  const first = active[0]!;
  const what = first.mode === 'hls' ? 'HLS' : 'вкладку';
  const title = active.length > 1
    ? `Идёт запись ${active.length} потоков (${active.length - paused} активных, ${paused} на паузе)`
    : paused > 0
      ? `Запись ${what} на паузе: ${first.tabTitle || first.pageUrl || 'текущая вкладка'}`
      : `Идёт запись ${what}: ${first.tabTitle || first.pageUrl || 'текущая вкладка'}`;
  return { active: active.length, paused, bytes, title };
}
