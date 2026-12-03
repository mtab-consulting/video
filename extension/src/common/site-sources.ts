import type { Candidate, TabSession } from './types';

export function siteSources(session: TabSession | undefined): Array<{ url: string; title: string }> {
  return (session?.candidates ?? [])
    .filter((candidate) => editableSource(candidate))
    .map((candidate) => ({
      url: candidate.url ?? '',
      title: candidate.title || pathnameOf(candidate.url || '') || 'Ролик с сайта',
    }));
}

export function editorPageUrl(base: string, source: string, notice = ''): string {
  const page = new URL(base);
  if (source.startsWith('http://') || source.startsWith('https://')) page.searchParams.set('source', source);
  if (notice === 'mse') page.searchParams.set('notice', notice);
  return page.href;
}

function editableSource(candidate: Candidate): boolean {
  const url = candidate.url ?? '';
  return !candidate.archived
    && !candidate.suppressed
    && (url.startsWith('http://') || url.startsWith('https://'))
    && candidate.drm !== 'confirmed'
    && candidate.drm !== 'suspected'
    && (candidate.downloadability === 'direct' || candidate.downloadability === 'assemble');
}

function pathnameOf(url: string): string {
  try {
    return new URL(url).pathname.split('/').filter(Boolean).pop() ?? '';
  } catch {
    return '';
  }
}
