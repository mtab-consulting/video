import browser from 'webextension-polyfill';
import {
  COMPANION_PERMISSIONS,
  DEFAULT_SITE_IMPORT,
  normalizeCompanionUrl,
  normalizeSiteImportSettings,
  type SiteImportSettings,
} from './site-import';

export { COMPANION_PERMISSIONS, DEFAULT_SITE_IMPORT, normalizeCompanionUrl, normalizeSiteImportSettings };
export type { SiteImportSettings };

const KEY = 'siteImport';

export async function readSiteImportSettings(): Promise<SiteImportSettings> {
  try {
    const stored = await browser.storage.local.get(KEY);
    return normalizeSiteImportSettings(stored[KEY]);
  } catch {
    return { ...DEFAULT_SITE_IMPORT };
  }
}

export async function writeSiteImportSettings(patch: Partial<SiteImportSettings>): Promise<SiteImportSettings> {
  const current = await readSiteImportSettings();
  const next: SiteImportSettings = {
    enabled: patch.enabled == null ? current.enabled : patch.enabled === true,
    companionUrl: patch.companionUrl == null ? current.companionUrl : normalizeCompanionUrl(patch.companionUrl) ?? current.companionUrl,
    companionToken: patch.companionToken == null ? current.companionToken : patch.companionToken.slice(0, 200),
  };
  await browser.storage.local.set({ [KEY]: next });
  return next;
}

/** Полное стирание настройки: выключенная функция не оставляет адрес и секрет в storage. */
export async function clearSiteImportSettings(): Promise<void> {
  try {
    await browser.storage.local.remove(KEY);
  } catch {
    /* Хранилище могло быть уже очищено. */
  }
}

export async function hasCompanionPermission(pattern: string = COMPANION_PERMISSIONS[0]): Promise<boolean> {
  try {
    return await browser.permissions.contains({ origins: [pattern] });
  } catch {
    return false;
  }
}

export async function dropCompanionPermission(): Promise<void> {
  try {
    await browser.permissions.remove({ origins: [...COMPANION_PERMISSIONS] });
  } catch {
    /* Разрешение могло не выдаваться. */
  }
}
