import browser from 'webextension-polyfill';
import {
  DEFAULT_DOWNLOAD_SETTINGS,
  DOWNLOAD_SETTINGS_KEY,
  normalizeDownloadSettings,
  type DownloadSettings,
} from '../common/download-settings';

export async function readDownloadSettings(): Promise<DownloadSettings> {
  try {
    const stored = await browser.storage.local.get(DOWNLOAD_SETTINGS_KEY);
    return normalizeDownloadSettings(stored[DOWNLOAD_SETTINGS_KEY]);
  } catch {
    return { ...DEFAULT_DOWNLOAD_SETTINGS };
  }
}

export async function writeDownloadSettings(patch: Partial<DownloadSettings>): Promise<DownloadSettings> {
  const current = await readDownloadSettings();
  const next = normalizeDownloadSettings({ ...current, ...patch });
  await browser.storage.local.set({ [DOWNLOAD_SETTINGS_KEY]: next });
  return next;
}
