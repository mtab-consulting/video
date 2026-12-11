import { maskUrl } from './url-utils';
import type { TabSession } from './types';
import { BUILD_STAMP, describeBuild, type BuildStamp } from './build-info';

/** Первая строка отчёта — отпечаток сборки: по нему видно, какая версия на самом деле установлена. */
export function buildDiagnosticReport(session: TabSession, stamp: BuildStamp = BUILD_STAMP): Record<string, unknown> {
  return {
    build: describeBuild(stamp),
    generatedAt: new Date().toISOString(),
    page: maskUrl(session.pageUrl),
    title: session.documentTitle ?? '',
    hookLate: session.hookLate,
    overflow: session.overflow,
    diagnostics: session.diagnostics.map((item) => ({
      code: item.code,
      title: item.title,
      detail: item.detail,
      action: item.action,
      subject: item.subject ? maskUrl(item.subject.endsWith('/*') ? item.subject.slice(0, -2) : item.subject) : undefined,
    })),
    inaccessibleFrames: session.inaccessibleFrames.map((frame) => ({
      url: maskUrl(frame.url),
      origin: frame.origin,
      reason: frame.reason,
    })),
    candidates: session.candidates.map((candidate) => ({
      sourceType: candidate.sourceType,
      origins: candidate.origins,
      url: candidate.url ? maskUrl(candidate.url) : undefined,
      mimeType: candidate.mimeType,
      validation: candidate.validation,
      downloadability: candidate.downloadability,
      confidence: candidate.confidence,
      httpStatus: candidate.httpStatus,
      drm: candidate.drm,
      archived: candidate.archived,
      suppressed: candidate.suppressed,
      hints: candidate.diagnosticHints,
      codes: candidate.diagnosticCodes,
      width: candidate.width,
      height: candidate.height,
      durationSec: candidate.durationSec,
      variantCount: candidate.variants?.length ?? 0,
      importSite: candidate.importSite,
      importUrl: candidate.importUrl ? maskUrl(candidate.importUrl) : undefined,
      importChecked: candidate.importChecked,
      importErrorCode: candidate.importError?.code,
      importFormatCount: candidate.importFormats?.length,
    })),
  };
}

export function reportContainsSecrets(report: unknown, secrets: string[]): boolean {
  const text = JSON.stringify(report);
  return secrets.some((secret) => secret.length > 0 && text.includes(secret));
}
