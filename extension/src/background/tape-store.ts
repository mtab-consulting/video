import browser from 'webextension-polyfill';
import { isTapeActive, type TapeState } from '../common/recording';
import { trimTapes } from '../common/tapes';

/**
 * Записи хранятся в session storage отдельным ключом, а не внутри сессии вкладки:
 * запись должна пережить закрытие popup и смену активной вкладки.
 */

const KEY = 'tapes';
let cache: TapeState[] | undefined;

export async function readTapes(): Promise<TapeState[]> {
  if (cache) return cache;
  try {
    const stored = await browser.storage.session.get(KEY);
    const value = stored[KEY];
    if (Array.isArray(value)) {
      cache = trimTapes(value.filter(isTape));
      return cache;
    }
  } catch (error) {
    console.warn('Не удалось прочитать записи', error);
  }
  cache = [];
  return cache;
}

export async function writeTapes(list: TapeState[]): Promise<TapeState[]> {
  const next = trimTapes(list);
  cache = next;
  try {
    await browser.storage.session.set({ [KEY]: JSON.parse(JSON.stringify(next)) as TapeState[] });
  } catch (error) {
    console.warn('Не удалось сохранить записи', error);
  }
  return next;
}

export async function findTape(id: string): Promise<TapeState | undefined> {
  return (await readTapes()).find((item) => item.id === id);
}

export async function upsertTape(tape: TapeState): Promise<TapeState[]> {
  const list = await readTapes();
  const index = list.findIndex((item) => item.id === tape.id);
  if (index >= 0) list[index] = tape;
  else list.unshift(tape);
  return writeTapes(list);
}

export async function patchTape(id: string, patch: Partial<TapeState>): Promise<TapeState | undefined> {
  const list = await readTapes();
  const index = list.findIndex((item) => item.id === id);
  if (index < 0) return undefined;
  const next = { ...list[index]!, ...patch };
  list[index] = next;
  await writeTapes(list);
  return next;
}

export async function activeTapes(): Promise<TapeState[]> {
  return (await readTapes()).filter(isTapeActive);
}

export async function dropTape(id: string): Promise<void> {
  const list = await readTapes();
  await writeTapes(list.filter((item) => item.id !== id));
}

function isTape(value: unknown): value is TapeState {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<TapeState>;
  return typeof record.id === 'string' && typeof record.tabId === 'number' && typeof record.phase === 'string';
}
