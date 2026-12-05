import type { Candidate, TabSession } from '../common/types';
import { detectSiteImport, type DetectedImport } from '../common/site-import';
import { stableId } from './candidate-manager';

/**
 * Детект «страница площадки — это ролик». Байтов у YouTube и VK в сети нет:
 * плеер держит MediaSource, поэтому обычный путь через `classifyUrl` ничего не
 * находит. Здесь появляется отдельный кандидат, который ссылается на страницу,
 * а не на файл, и помечен как `companion`.
 */
export const SITE_IMPORT_CONFIDENCE = 88;

export function detectedImportFor(pageUrl: string | undefined): DetectedImport | null {
  return detectSiteImport(pageUrl);
}

export function applySiteImport(session: TabSession, pageUrl: string, title?: string, now = Date.now()): boolean {
  const detected = detectSiteImport(pageUrl);
  if (!detected) return false;
  const id = stableId([String(session.tabId), 'site-import', detected.canonicalUrl]);
  const existing = session.candidates.find((candidate) => candidate.id === id);
  if (existing) {
    existing.lastSeenAt = now;
    existing.archived = false;
    if (title && !existing.title) existing.title = title;
    return true;
  }
  session.candidates.push(siteCandidate(session.tabId, detected, pageUrl, title, now));
  return true;
}

export function siteCandidate(tabId: number, detected: DetectedImport, pageUrl: string, title?: string, now = Date.now()): Candidate {
  return {
    id: stableId([String(tabId), 'site-import', detected.canonicalUrl]),
    tabId,
    frameId: 0,
    pageUrl,
    frameUrl: pageUrl,
    sourceType: 'page',
    origins: ['site-adapter'],
    title: title || detected.label,
    drm: 'unknown',
    downloadability: 'companion',
    validation: 'unverified',
    confidence: SITE_IMPORT_CONFIDENCE,
    firstSeenAt: now,
    lastSeenAt: now,
    diagnosticHints: [`Страница ${detected.label}: ролик собирается локальным helper'ом через yt-dlp.`],
    diagnosticCodes: [],
    archived: false,
    suppressed: false,
    sawCurrentSrc: false,
    importSite: detected.site,
    importId: detected.id,
    importUrl: detected.canonicalUrl,
  };
}

/** Прячет площадочную карточку, когда функция выключена. */
export function removeSiteImports(session: TabSession): void {
  session.candidates = session.candidates.filter((candidate) => candidate.sourceType !== 'page');
}

export function isSiteImportCandidate(candidate: Candidate): boolean {
  return candidate.sourceType === 'page' && Boolean(candidate.importSite && candidate.importId && candidate.importUrl);
}
